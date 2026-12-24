import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { brotliCompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { applyFixes, planFixes } from "../src/fix.js";
import { style } from "../src/report.js";
import { executablePath, install, type ServerContext, serverHome } from "../src/server.js";
import { GITHUB_TOKEN, put, read, useTempDir } from "./helpers.js";

// Records the mode every file is created with, to show nothing is ever written with looser permissions first.
const calls = vi.hoisted(() => [] as { fn: string; path: string; mode?: number }[]);
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const modeOf = (options: unknown) => (typeof options === "object" && options !== null ? (options as { mode?: number }).mode : undefined);
  return {
    ...fs,
    writeFileSync: ((path, data, options) => {
      calls.push({ fn: "writeFileSync", path: String(path), mode: modeOf(options) });
      return fs.writeFileSync(path, data, options);
    }) as typeof fs.writeFileSync,
    createWriteStream: ((path, options) => {
      calls.push({ fn: "createWriteStream", path: String(path), mode: modeOf(options) });
      return fs.createWriteStream(path, options);
    }) as typeof fs.createWriteStream,
    chmodSync: ((path, mode) => {
      calls.push({ fn: "chmodSync", path: String(path), mode: Number(mode) });
      return fs.chmodSync(path, mode);
    }) as typeof fs.chmodSync,
    copyFileSync: ((src, dest, mode) => {
      calls.push({ fn: "copyFileSync", path: String(dest) });
      return fs.copyFileSync(src, dest, mode);
    }) as typeof fs.copyFileSync,
  };
});

const homeDir = useTempDir("toolstile-permissions-");
beforeEach(() => { calls.length = 0; });

describe.skipIf(process.platform === "win32")("file permissions", () => {
  it("creates secrets.env and config backups owner-only before they are renamed into place", async () => {
    const home = homeDir();
    const config = join(home, ".cursor", "mcp.json");
    put(config, { mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN } } } }, 0o600);
    const secretsFile = join(home, ".config", "toolstile", "secrets.env");
    put(secretsFile, "# existing\n", 0o644);
    const before = read(config);
    calls.length = 0;

    const plan = await planFixes({ home, cwd: null, platform: "darwin", env: { SHELL: "/bin/zsh" }, fetch: (async () => new Response("", { status: 404 })) as typeof fetch });
    const result = applyFixes(plan, plan.fixes.filter((f) => f.rule === "plaintext-secret"), { home });
    expect(result.failed).toEqual([]);

    const secretWrites = calls.filter((c) => c.fn === "writeFileSync" && c.path.startsWith(`${realpathSync(secretsFile)}.toolstile-`));
    expect(secretWrites).toHaveLength(1);
    expect(secretWrites[0]!.mode).toBe(0o600);
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
    expect(read(secretsFile)).toContain(`export TOOLSTILE_MCP_GH_GITHUB_TOKEN='${GITHUB_TOKEN}'`);
    expect(calls.some((c) => c.fn === "chmodSync" && c.path === secretsFile)).toBe(false);

    expect(calls.some((c) => c.fn === "copyFileSync")).toBe(false);
    const [backup] = readdirSync(result.backups!);
    const copy = join(result.backups!, backup!);
    const backupWrites = calls.filter((c) => c.fn === "writeFileSync" && c.path.startsWith(`${copy}.toolstile-`));
    expect(backupWrites.map((c) => c.mode)).toEqual([0o600]);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(readFileSync(copy, "utf8")).toBe(before);
  });

  it("keeps a symlinked secrets.env pointing at its target and backs up a config byte for byte", async () => {
    const home = homeDir();
    const config = join(home, ".codex", "config.toml");
    const original = Buffer.concat([Buffer.from("# caf"), Buffer.from([0xe9]), Buffer.from(` latin-1 comment\n[mcp_servers.gh]\nurl = "https://gh.example.com/mcp"\n\n[mcp_servers.gh.http_headers]\nGITHUB_TOKEN = "${GITHUB_TOKEN}"\n`)]);
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(config, original, { mode: 0o600 });
    const dotfiles = join(home, "dotfiles", "secrets.env");
    put(dotfiles, "# mine\n", 0o600);
    const secretsFile = join(home, ".config", "toolstile", "secrets.env");
    mkdirSync(join(home, ".config", "toolstile"), { recursive: true });
    symlinkSync(dotfiles, secretsFile);

    const plan = await planFixes({ home, cwd: null, platform: "darwin", env: { SHELL: "/bin/zsh" }, fetch: (async () => new Response("", { status: 404 })) as typeof fetch });
    const result = applyFixes(plan, plan.fixes.filter((f) => f.rule === "plaintext-secret"), { home });
    expect(result.failed).toEqual([]);
    expect(lstatSync(secretsFile).isSymbolicLink()).toBe(true);
    expect(read(dotfiles)).toContain(`export TOOLSTILE_MCP_GH_GITHUB_TOKEN='${GITHUB_TOKEN}'`);
    expect(statSync(dotfiles).mode & 0o777).toBe(0o600);
    const [backup] = readdirSync(result.backups!);
    expect(readFileSync(join(result.backups!, backup!))).toEqual(original);
  });

  it("downloads to a random owner-only file and makes it executable only once the checksum matches", async () => {
    const exe = Buffer.from("#!/bin/sh\necho 1.0.0\n");
    const files = (checksum: string): Record<string, Buffer | string> => ({
      "toolstile-server-linux-x64.br": brotliCompressSync(exe),
      "toolstile-server-linux-x64.sha256": `${checksum}  toolstile-server-linux-x64\n`,
    });
    const context = (served: Record<string, Buffer | string>): ServerContext => ({
      home: homeDir(), env: { TOOLSTILE_SERVER_DOWNLOAD_URL: "https://releases.test/v1" },
      platform: "linux", arch: "x64", stdout: new PassThrough(), stderr: new PassThrough(), style: style(false),
      fetch: (async (url: string) => {
        const file = served[url.replace("https://releases.test/v1/", "")];
        return file === undefined ? new Response("missing", { status: 404 }) : new Response(typeof file === "string" ? file : new Uint8Array(file));
      }) as typeof fetch,
      run: async () => 0,
    });
    const temporary = (c: { path: string }) => /\.download-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(c.path);

    const ctx = context(files("0".repeat(64)));
    await expect(install(ctx)).rejects.toThrow(/does not match its published checksum/);
    const rejected = calls.filter(temporary);
    expect(rejected.map((c) => [c.fn, c.mode])).toEqual([["createWriteStream", 0o600]]);
    expect(readdirSync(serverHome(ctx))).toEqual([]);

    calls.length = 0;
    expect(await install(context(files(createHash("sha256").update(exe).digest("hex"))))).toBe("1.0.0");
    const accepted = calls.filter(temporary);
    expect(accepted.map((c) => [c.fn, c.mode])).toEqual([["createWriteStream", 0o600], ["chmodSync", 0o700]]);
    expect(accepted[0]!.path).not.toBe(rejected[0]!.path);
    expect(statSync(executablePath(ctx)).mode & 0o777).toBe(0o700);
  });
});
