import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress } from "node:zlib";
import { posixQuote } from "./checks.js";
import { fileText } from "./file-lock.js";
import type { Style } from "./report.js";
import { isLoopback, localDataDir, secureScheme } from "./servers.js";

export const RELEASES = "https://github.com/toolstile/toolstile/releases";
export const PLATFORMS = ["darwin-arm64", "linux-arm64", "linux-x64"];
const NAME = "toolstile-server";

export interface ServerContext {
  home: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  arch: string;
  fetch: typeof fetch;
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  style: Style;
  run?: (file: string, args: string[]) => Promise<number>;
}

export class ServerError extends Error {}

export const serverHome = ({ home, env }: Pick<ServerContext, "home" | "env">) =>
  env.TOOLSTILE_SERVER_HOME ? resolve(env.TOOLSTILE_SERVER_HOME) : join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), NAME);

export const executablePath = (ctx: Pick<ServerContext, "home" | "env">) => join(serverHome(ctx), NAME);

export function dataDir(ctx: Pick<ServerContext, "home" | "env">, args: string[]): string {
  const i = args.findIndex((a) => a === "--data-dir" || a.startsWith("--data-dir="));
  const given = i === -1 ? undefined : args[i]!.includes("=") ? args[i]!.slice(args[i]!.indexOf("=") + 1) : args[i + 1];
  return resolve(given ?? localDataDir(ctx));
}

function target(ctx: Pick<ServerContext, "platform" | "arch">): string {
  const id = `${ctx.platform}-${ctx.arch}`;
  if (!PLATFORMS.includes(id))
    throw new ServerError(
      `There is no toolstile-server build for ${id} yet (available: ${PLATFORMS.join(", ")}). Run it from source instead: https://github.com/toolstile/toolstile/blob/main/docs/local-operation.md`,
    );
  return `${NAME}-${id}`;
}

export function downloadBase(ctx: Pick<ServerContext, "env">, release = "latest"): string {
  const custom = ctx.env.TOOLSTILE_SERVER_DOWNLOAD_URL;
  if (custom) {
    const url = new URL(custom);
    if (!secureScheme(url)) throw new ServerError("TOOLSTILE_SERVER_DOWNLOAD_URL must use https://");
    return url.href.replace(/\/$/, "");
  }
  return release === "latest" ? `${RELEASES}/latest/download` : `${RELEASES}/download/${encodeURIComponent(release)}`;
}

const say = (ctx: ServerContext, text = "") => ctx.stderr.write(`${text}\n`);

function runner(ctx: ServerContext) {
  return ctx.run ?? ((file: string, args: string[]) =>
    new Promise<number>((done, fail) => {
      const child = spawn(file, args, { stdio: "inherit", detached: true });
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      let interrupted = 0;
      const forward = (signal: NodeJS.Signals) => {
        if (signal === "SIGINT") {
          if (Date.now() - interrupted < 1000) return;
          interrupted = Date.now();
        }
        child.kill(signal);
      };
      for (const s of signals) process.on(s, forward);
      child.once("error", fail);
      child.once("exit", (code, signal) => {
        for (const s of signals) process.off(s, forward);
        done(code ?? (signal ? 1 : 0));
      });
    }));
}

function capture(file: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.once("error", fail);
    child.once("exit", (code) => (code === 0 ? done(out.trim()) : fail(new Error(`exited with ${code}`))));
  });
}

async function get(ctx: ServerContext, url: string): Promise<Response> {
  let current = new URL(url);
  for (let hop = 0; hop < 6; hop++) {
    if (!secureScheme(current)) throw new ServerError(`Refusing to download from ${current.origin}: it is not HTTPS`);
    let response: Response;
    try { response = await ctx.fetch(current.href, { redirect: "manual" }); }
    catch (error) { throw new ServerError(`Could not download ${url}: ${(error as Error).message}`); }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      current = new URL(location, current);
      continue;
    }
    if (response.status === 404)
      throw new ServerError(`${url} was not found. Check the release name, or that this release has a build for your platform.`);
    if (!response.ok || !response.body) throw new ServerError(`Downloading ${url} failed (HTTP ${response.status})`);
    return response;
  }
  throw new ServerError(`Downloading ${url} redirected too many times`);
}

function progress(ctx: ServerContext, total: number) {
  let seen = 0;
  let shown = -1;
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      seen += chunk.length;
      const step = total ? Math.floor((seen / total) * 100) : Math.floor(seen / 1048576);
      if (ctx.stderr.isTTY && step !== shown) {
        shown = step;
        ctx.stderr.write(`\r  ${total ? `${step}% ` : ""}${(seen / 1048576).toFixed(1)} MB`);
      }
      next(null, chunk);
    },
    flush(done) {
      if (ctx.stderr.isTTY) ctx.stderr.write("\r\x1b[2K");
      done();
    },
  });
}

export async function install(ctx: ServerContext, options: { release?: string; from?: string } = {}): Promise<string> {
  const destination = executablePath(ctx);
  mkdirSync(serverHome(ctx), { recursive: true, mode: 0o700 });
  const temporary = `${destination}.download-${process.pid}`;
  try {
    if (options.from) {
      const source = resolve(options.from);
      if (!existsSync(source)) throw new ServerError(`${source} does not exist`);
      say(ctx, `Installing ${source}`);
      const output = createWriteStream(temporary, { mode: 0o755 });
      if (source.endsWith(".br")) await pipeline(createReadStream(source), createBrotliDecompress(), output);
      else await pipeline(createReadStream(source), output);
    } else {
      const name = target(ctx);
      const base = downloadBase(ctx, options.release);
      const expected = (await (await get(ctx, `${base}/${name}.sha256`)).text()).trim().split(/\s+/)[0] ?? "";
      if (!/^[a-f0-9]{64}$/.test(expected)) throw new ServerError(`${base}/${name}.sha256 is not a SHA-256 checksum`);
      const response = await get(ctx, `${base}/${name}.br`);
      say(ctx, `Downloading ${name} (${options.release ?? "latest"})`);
      const hash = createHash("sha256");
      await pipeline(
        Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
        progress(ctx, Number(response.headers.get("content-length")) || 0),
        createBrotliDecompress(),
        new Transform({ transform(chunk: Buffer, _encoding, next) { hash.update(chunk); next(null, chunk); } }),
        createWriteStream(temporary, { mode: 0o755 }),
      );
      if (hash.digest("hex") !== expected)
        throw new ServerError("The download does not match its published checksum, so it was not installed. Try again.");
    }
    let version: string;
    try { version = await capture(temporary, ["version"]); }
    catch (error) { throw new ServerError(`The downloaded executable does not run on this machine (${(error as Error).message})`); }
    if (existsSync(destination)) renameSync(destination, `${destination}.previous`);
    renameSync(temporary, destination);
    say(ctx, `Installed toolstile-server ${version} at ${destination}`);
    return version;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function running(directory: string): number | undefined {
  try {
    const pid = Number(readFileSync(join(directory, "pglite.owner"), "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch { return undefined; }
}

const INIT_OPTIONS = ["--origin", "--listen", "--port"];

export function split(args: string[], names: string[]) {
  const own: Record<string, string> = {};
  const rest: string[] = [];
  const forward: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    // --edge is shorthand for --release edge, the build of the newest main.
    if (a === "--edge" && names.includes("--release")) {
      if (own["--release"]) throw new ServerError("Use either --edge or --release, not both");
      own["--release"] = "edge";
      forward.push("--release", "edge");
    } else if (names.includes(name)) {
      if (name === "--release" && own["--release"]) throw new ServerError("Use either --edge or --release, not both");
      const value = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (!value || value.startsWith("-")) throw new ServerError(`${name} needs a value`);
      own[name] = value;
      forward.push(name, value);
    } else rest.push(a);
  }
  return { own, rest, forward };
}

export async function start(ctx: ServerContext, args: string[]): Promise<number> {
  const { own, rest: other } = split(args, ["--email", "--data-dir"]);
  const { forward: initArgs, rest } = split(other, INIT_OPTIONS);
  const run = runner(ctx);
  const executable = executablePath(ctx);
  if (!existsSync(executable)) await install(ctx);
  const directory = dataDir(ctx, own["--data-dir"] ? ["--data-dir", own["--data-dir"]] : []);
  const pid = running(directory);
  if (pid) throw new ServerError(`The instance in ${directory} is already running (process ${pid})`);
  const data = ["--data-dir", directory];
  const fresh = !existsSync(join(directory, "instance.json"));
  if (fresh) {
    if ((await run(executable, ["init", ...initArgs, ...data])) !== 0) return 1;
  } else if (initArgs.length)
    throw new ServerError(`${directory} is already initialized; --origin, --listen and --port apply only to a new instance.`);
  const origin = instanceOrigin(directory);
  const loopback = origin !== undefined && isLoopbackOrigin(origin);
  if (own["--email"]) {
    if ((await run(executable, ["bootstrap", own["--email"], ...data])) !== 0) return 1;
    say(ctx, ctx.style.dim("Open the invitation link once the server is listening, then create your account."));
  } else if (fresh && !loopback) {
    const dir = own["--data-dir"] ? ` --data-dir ${shellQuote(directory)}` : "";
    say(ctx, `No account exists yet. Stop the server (Ctrl-C), then run: npx toolstile server start --email you@example.com${dir}`);
  }
  if (origin && !(fresh && loopback))
    say(ctx, `Connect Claude Code: claude mcp add --transport http toolstile ${origin}/mcp`);
  return run(executable, ["start", ...rest, ...data]);
}

export const shellQuote = (value: string) => (/^[\w./~-]+$/.test(value) ? value : posixQuote(value));

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && isLoopback(url.hostname);
  } catch { return false; }
}

function instanceOrigin(directory: string): string | undefined {
  try {
    const origin = (JSON.parse(fileText(join(directory, "instance.json")) ?? "") as { origin?: unknown }).origin;
    return typeof origin === "string" ? origin : undefined;
  } catch { return undefined; }
}

export async function upgrade(ctx: ServerContext, args: string[]): Promise<number> {
  const { own, rest } = split(args, ["--release", "--from", "--data-dir"]);
  if (rest.length) throw new ServerError(`Unknown option: ${rest[0]}`);
  const directory = dataDir(ctx, own["--data-dir"] ? ["--data-dir", own["--data-dir"]] : []);
  const pid = running(directory);
  if (pid) throw new ServerError(`Stop the server first (process ${pid}), then upgrade.`);
  const executable = executablePath(ctx);
  const initialized = existsSync(join(directory, "instance.json"));
  if (!existsSync(executable)) {
    if (initialized)
      throw new ServerError(`toolstile-server is not installed here, so ${directory} cannot be backed up first. Back it up with the executable that runs it, then use: npx toolstile server install`);
    await install(ctx, { release: own["--release"], from: own["--from"] });
    return 0;
  }
  const current = await capture(executable, ["version"]).catch(() => "unknown");
  if (initialized) {
    const backup = join(serverHome(ctx), "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-${current.replace(/[^\w.-]/g, "_")}`);
    mkdirSync(join(serverHome(ctx), "backups"), { recursive: true, mode: 0o700 });
    if ((await runner(ctx)(executable, ["backup", backup, "--data-dir", directory])) !== 0)
      throw new ServerError("The backup failed, so nothing was upgraded.");
    say(ctx, `Backed up the instance to ${backup}`);
  }
  const next = await install(ctx, { release: own["--release"], from: own["--from"] });
  say(ctx, `Upgraded ${current} → ${next}. The previous executable is ${executable}.previous; start the server to apply migrations.`);
  return 0;
}

export function uninstall(ctx: ServerContext): number {
  const executable = executablePath(ctx);
  if (!existsSync(executable)) { say(ctx, "toolstile-server is not installed."); return 0; }
  rmSync(executable, { force: true });
  rmSync(`${executable}.previous`, { force: true });
  say(ctx, `Removed ${executable}. Instance data and backups were kept.`);
  return 0;
}

export async function passthrough(ctx: ServerContext, args: string[]): Promise<number> {
  const executable = executablePath(ctx);
  if (!existsSync(executable)) throw new ServerError("toolstile-server is not installed. Run: npx toolstile server install");
  return runner(ctx)(executable, args);
}
