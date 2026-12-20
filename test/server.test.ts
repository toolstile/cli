import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { brotliCompressSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { shellQuote } from "../src/checks.js";
import { style } from "../src/report.js";
import {
  dataDir, downloadBase, executablePath, install, isLoopbackOrigin,
  type ServerContext, ServerError, serverHome, split, start, uninstall, upgrade,
} from "../src/server.js";
import { put, useTempDir } from "./helpers.js";

const homeDir = useTempDir("toolstile-server-");
const script = (version: string) => Buffer.from(`#!/bin/sh\necho ${version}\n`);
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function context(files: Record<string, Buffer | string> = {}, overrides: Partial<ServerContext> = {}) {
  const requests: string[] = [], calls: string[][] = [];
  const stderr = new PassThrough();
  let err = "";
  stderr.on("data", (c) => (err += c));
  const ctx: ServerContext = {
    home: homeDir(), env: { TOOLSTILE_SERVER_DOWNLOAD_URL: "https://releases.test/v1" },
    platform: "linux", arch: "x64", stderr, style: style(false),
    fetch: (async (url: string) => {
      requests.push(url);
      const file = files[url.replace("https://releases.test/v1/", "")];
      return file === undefined ? new Response("missing", { status: 404 }) : new Response(typeof file === "string" ? file : new Uint8Array(file));
    }) as typeof fetch,
    run: async (file, args) => { calls.push([file, ...args]); return 0; },
    ...overrides,
  };
  return { ctx, requests, calls, stderr: () => err };
}

function release(version: string, checksum?: string) {
  const exe = script(version);
  return { "toolstile-server-linux-x64.br": brotliCompressSync(exe), "toolstile-server-linux-x64.sha256": `${checksum ?? sha256(exe)}  toolstile-server-linux-x64\n` };
}

describe.skipIf(process.platform === "win32")("toolstile server", () => {
  it("resolves paths, download URLs, shell quoting and loopback origins", () => {
    const home = homeDir();
    const { ctx } = context();
    expect(serverHome(ctx)).toBe(join(home, ".local", "share", "toolstile-server"));
    expect(serverHome({ home, env: { XDG_DATA_HOME: join(home, "xdg") } })).toBe(join(home, "xdg", "toolstile-server"));
    expect(dataDir(ctx)).toBe(join(home, ".local", "share", "toolstile"));
    expect(dataDir(ctx, "/srv/b")).toBe("/srv/b");
    expect(downloadBase({ env: {} })).toBe("https://github.com/toolstile/toolstile/releases/latest/download");
    expect(downloadBase({ env: {} }, "v1.2.0")).toBe("https://github.com/toolstile/toolstile/releases/download/v1.2.0");
    expect(downloadBase({ env: { TOOLSTILE_SERVER_DOWNLOAD_URL: "http://127.0.0.1:9000/" } })).toBe("http://127.0.0.1:9000");
    expect(() => downloadBase({ env: { TOOLSTILE_SERVER_DOWNLOAD_URL: "http://example.com" } })).toThrow(ServerError);
    expect(shellQuote("/tmp/Toolstile Data")).toBe("'/tmp/Toolstile Data'");
    expect(shellQuote("/tmp/it's")).toBe("'/tmp/it'\\''s'");
    expect(isLoopbackOrigin("http://127.0.0.1:4310")).toBe(true);
    expect(isLoopbackOrigin("http://[::1]:4310")).toBe(true);
    expect(isLoopbackOrigin("https://127.0.0.1:4310")).toBe(false);
    expect(isLoopbackOrigin("http://192.168.1.2:4310")).toBe(false);
  });

  it("installs verified downloads, keeps previous, rejects bad checksums/non-HTTPS redirects/missing/unsupported, and installs local builds", async () => {
    const first = context(release("1.0.0"));
    expect(await install(first.ctx)).toBe("1.0.0");
    const path = executablePath(first.ctx);
    expect(await install(context(release("1.1.0")).ctx)).toBe("1.1.0");
    expect(readFileSync(path)).toEqual(script("1.1.0"));
    expect(readFileSync(`${path}.previous`)).toEqual(script("1.0.0"));

    const files = release("1.0.0");
    const fetchVia = (target: string) => (async (url: string) =>
      url.startsWith("https://releases.test/")
        ? new Response(null, { status: 302, headers: { location: `${target}/${url.split("/").at(-1)}` } })
        : new Response(typeof files[url.split("/").at(-1) as keyof typeof files] === "string"
            ? (files[url.split("/").at(-1) as keyof typeof files] as string)
            : new Uint8Array(files[url.split("/").at(-1) as keyof typeof files] as Buffer))) as typeof fetch;
    expect(await install(context({}, { fetch: fetchVia("https://storage.test") }).ctx)).toBe("1.0.0");
    await expect(install(context({}, { fetch: fetchVia("http://storage.test") }).ctx)).rejects.toThrow(/not HTTPS/);
    await expect(install(context().ctx)).rejects.toThrow(/was not found/);
    await expect(install(context(release("1.0.0"), { platform: "win32" }).ctx)).rejects.toThrow(/no toolstile-server build/);

    const raw = join(homeDir(), "local-srv");
    writeFileSync(raw, script("2.0.0"));
    expect(await install(first.ctx, { from: raw })).toBe("2.0.0");
    writeFileSync(`${raw}.br`, brotliCompressSync(script("2.1.0")));
    expect(await install(first.ctx, { from: `${raw}.br` })).toBe("2.1.0");
  });

  it("refuses a bad checksum and leaves nothing behind", async () => {
    const { ctx } = context(release("1.0.0", "0".repeat(64)));
    await expect(install(ctx)).rejects.toThrow(/does not match its published checksum/);
    expect(readdirSync(serverHome(ctx))).toEqual([]);
  });

  it("caps what a download unpacks to, bounds the checksum file and leaves nothing behind", async () => {
    // A real executable padded with a long comment: it compresses to almost nothing but unpacks to over 1 MiB
    const big = Buffer.concat([script("1.0.0"), Buffer.from(`#${" ".repeat(1024 * 1024)}\n`)]);
    const bomb = { "toolstile-server-linux-x64.br": brotliCompressSync(big), "toolstile-server-linux-x64.sha256": `${sha256(big)}  toolstile-server-linux-x64\n` };
    expect(bomb["toolstile-server-linux-x64.br"].length).toBeLessThan(1024);
    const { ctx } = context(bomb, { limits: { bytes: 64 * 1024 } });
    await expect(install(ctx)).rejects.toThrow(/larger than/);
    expect(readdirSync(serverHome(ctx))).toEqual([]);
    expect(await install(context(bomb, { limits: { bytes: big.length } }).ctx)).toBe("1.0.0");

    const padded = context({ ...release("1.0.0"), "toolstile-server-linux-x64.sha256": `${sha256(script("1.0.0"))}${" ".repeat(5000)}` });
    await expect(install(padded.ctx)).rejects.toThrow(/size limit/);
    expect(padded.requests.some((url) => url.endsWith(".br"))).toBe(false);
  });

  it("caps the compressed download too", async () => {
    const noise = Buffer.from(Array.from({ length: 200 * 1024 }, (_, i) => (i * 2654435761) >>> 24));
    const { ctx } = context({ "toolstile-server-linux-x64.br": noise, "toolstile-server-linux-x64.sha256": `${sha256(noise)}  x\n` }, { limits: { bytes: 64 * 1024 } });
    await expect(install(ctx)).rejects.toThrow(/larger than/);
    expect(readdirSync(serverHome(ctx))).toEqual([]);
  });

  it("keeps a slow but steady download going, and explains network failures", async () => {
    const files = release("1.0.0");
    const br = files["toolstile-server-linux-x64.br"];
    const trickle = (data: Uint8Array, gapMs: number) => {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise((r) => setTimeout(r, gapMs));
          if (offset >= data.length) return c.close();
          c.enqueue(data.subarray(offset, ++offset));
        },
      });
    };
    const slow = context({}, {
      limits: { idleMs: 60 },
      fetch: (async (url: string) => url.endsWith(".sha256")
        ? new Response(files["toolstile-server-linux-x64.sha256"])
        : new Response(trickle(new Uint8Array(br), 15))) as typeof fetch,
    });
    const started = Date.now();
    expect(await install(slow.ctx)).toBe("1.0.0");
    expect(Date.now() - started).toBeGreaterThan(60);

    const reset = context({}, {
      fetch: (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: new Error("getaddrinfo ENOTFOUND releases.test") }); }) as typeof fetch,
    });
    await expect(install(reset.ctx)).rejects.toThrow("fetch failed: getaddrinfo ENOTFOUND releases.test");
  });

  it("gives up on a download that stops responding", async () => {
    const files = release("1.0.0");
    const hung = context({}, { limits: { idleMs: 20 }, fetch: (() => new Promise(() => {})) as typeof fetch });
    await expect(install(hung.ctx)).rejects.toThrow(/timed out/);

    const stalledChecksum = context({}, {
      limits: { idleMs: 20 },
      fetch: (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("ab")); } }))) as typeof fetch,
    });
    await expect(install(stalledChecksum.ctx)).rejects.toThrow(/sha256 timed out/);

    const signals: (AbortSignal | undefined)[] = [];
    const stalled = context({}, {
      limits: { idleMs: 20 },
      fetch: (async (url: string, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        if (url.endsWith(".sha256")) return new Response(files["toolstile-server-linux-x64.sha256"]);
        const exe = files["toolstile-server-linux-x64.br"];
        return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(exe.subarray(0, 4))); } }));
      }) as typeof fetch,
    });
    await expect(install(stalled.ctx)).rejects.toThrow(/timed out/);
    expect(readdirSync(serverHome(stalled.ctx))).toEqual([]);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(signals[1]!.aborted).toBe(true);
  });

  it("reads --edge as --release edge, and refuses both together", () => {
    expect(split(["--edge"], ["--release", "--from"]).own).toEqual({ "--release": "edge" });
    expect(split(["--edge"], ["--release"]).forward).toEqual(["--release", "edge"]);
    expect(split(["--edge"], ["--from"]).rest).toEqual(["--edge"]);
    expect(() => split(["--edge", "--release", "v0.2.0"], ["--release"])).toThrow(/either --edge or --release/);
    expect(() => split(["--release=v0.2.0", "--edge"], ["--release"])).toThrow(/either --edge or --release/);
  });

  it("initializes, bootstraps, handles loopback vs remote first start, and rejects re-init or running start", async () => {
    const home = homeDir();
    const { ctx, calls } = context(release("1.0.0"));
    const data = join(home, "instance");
    expect(await start(ctx, ["--data-dir", data, "--email", "you@example.com", "--port", "4500"])).toBe(0);
    const exe = executablePath(ctx);
    expect(calls).toEqual([
      [exe, "init", "--port", "4500", "--data-dir", data],
      [exe, "bootstrap", "you@example.com", "--data-dir", data],
      [exe, "start", "--data-dir", data],
    ]);

    for (const [dirName, origin, expectEmailHint] of [
      ["loop", "http://127.0.0.1:4310", false],
      ["Toolstile Data", "https://tools.example.com", true],
    ] as const) {
      const s = context(release("1.0.0"));
      const d = join(home, dirName);
      const origRun = s.ctx.run!;
      s.ctx.run = async (f, a) => {
        if (a[0] === "init") put(join(d, "instance.json"), { origin });
        return origRun(f, a);
      };
      expect(await start(s.ctx, ["--data-dir", d])).toBe(0);
      if (expectEmailHint) expect(s.stderr()).toContain(`--data-dir '${d}'`);
      else expect(s.stderr()).not.toMatch(/bootstrap|Connect Claude Code/);
    }

    put(join(data, "instance.json"), { origin: "http://127.0.0.1:4310" });
    await expect(start(ctx, ["--data-dir", data, "--port", "1"])).rejects.toThrow(/already initialized/);
    writeFileSync(join(data, "pglite.owner"), String(process.pid));
    await expect(start(ctx, ["--data-dir", data])).rejects.toThrow(/already running/);
    await expect(upgrade(ctx, ["--data-dir", data])).rejects.toThrow(/Stop the server first/);
  });

  it("upgrades with backup, validates options, and uninstalls without deleting data", async () => {
    const home = homeDir();
    const { ctx, calls } = context(release("1.0.0"));
    const data = join(home, "instance");
    put(join(data, "instance.json"), {});
    await expect(upgrade(ctx, ["--data-dir", data])).rejects.toThrow(/cannot be backed up first/);
    await install(ctx);
    await expect(upgrade(ctx, ["--bad", data])).rejects.toThrow(/Unknown option/);
    await expect(upgrade(ctx, ["--data-dir="])).rejects.toThrow(/--data-dir needs a value/);
    expect(await upgrade(ctx, ["--data-dir", data])).toBe(0);
    expect(calls[0]!.slice(1, 2)).toEqual(["backup"]);
    expect(existsSync(`${executablePath(ctx)}.previous`)).toBe(true);

    expect(uninstall(ctx)).toBe(0);
    expect(existsSync(executablePath(ctx))).toBe(false);
    expect(existsSync(join(data, "instance.json"))).toBe(true);
  });
});
