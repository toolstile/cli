import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress } from "node:zlib";
import { boundedText } from "./bounds.js";
import { shellQuote } from "./checks.js";
import { parseOptions } from "./flags.js";
import type { Style } from "./report.js";
import { instanceOrigin, isLoopback, localDataDir, secureScheme } from "./servers.js";

const RELEASES = "https://github.com/toolstile/toolstile/releases";
const PLATFORMS = ["darwin-arm64", "linux-arm64", "linux-x64"];
const NAME = "toolstile-server";
/** Largest toolstile-server executable a download may decompress to, so a crafted archive cannot fill the disk. */
export const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024;
/** How long a download may wait for a response, or for more data, before it gives up. */
export const DOWNLOAD_IDLE_MS = 60_000;

export interface ServerContext {
  home: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  arch: string;
  fetch: typeof fetch;
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  style: Style;
  run?: (file: string, args: string[]) => Promise<number>;
  /** Overrides MAX_EXECUTABLE_BYTES and DOWNLOAD_IDLE_MS. */
  limits?: { bytes?: number; idleMs?: number };
}

export class ServerError extends Error {}

export const serverHome = ({ home, env }: Pick<ServerContext, "home" | "env">) =>
  env.TOOLSTILE_SERVER_HOME ? resolve(env.TOOLSTILE_SERVER_HOME) : join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), NAME);

export const executablePath = (ctx: Pick<ServerContext, "home" | "env">) => join(serverHome(ctx), NAME);

export const dataDir = (ctx: Pick<ServerContext, "home" | "env">, given?: string) =>
  resolve(given ?? localDataDir(ctx));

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

interface Download {
  response: Response;
  signal: AbortSignal;
  /** Fails if the download stops sending data. */
  stalled: Promise<never>;
  /** Restarts the idle timer; call on every chunk received. */
  touch(): void;
  done(): void;
}

/** Node's fetch reports network failures as "fetch failed" or "terminated" with the reason in `cause`. */
function failure(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  const cause = (error as { cause?: { message?: unknown } })?.cause?.message;
  return typeof cause === "string" && cause && cause !== message ? `${message}: ${cause}` : message;
}

async function get(ctx: ServerContext, url: string): Promise<Download> {
  const idleMs = ctx.limits?.idleMs ?? DOWNLOAD_IDLE_MS;
  const controller = new AbortController();
  const timeout = new ServerError(`Downloading ${url} timed out: nothing arrived for ${Math.round(idleMs / 1000)} seconds`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(timeout), idleMs);
  };
  const done = () => clearTimeout(timer);
  const stalled = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(timeout), { once: true }));
  stalled.catch(() => {});
  try {
    let current = new URL(url);
    for (let hop = 0; hop < 6; hop++) {
      touch();
      if (!secureScheme(current)) throw new ServerError(`Refusing to download from ${current.origin}: it is not HTTPS`);
      let response: Response;
      try { response = await Promise.race([ctx.fetch(current.href, { redirect: "manual", signal: controller.signal }), stalled]); }
      catch (error) {
        if (error === timeout) throw error;
        throw new ServerError(`Could not download ${url}: ${failure(error)}`);
      }
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        void response.body?.cancel().catch(() => {});
        current = new URL(location, current);
        continue;
      }
      if (response.status === 404)
        throw new ServerError(`${url} was not found. Check the release name, or that this release has a build for your platform.`);
      if (!response.ok || !response.body) throw new ServerError(`Downloading ${url} failed (HTTP ${response.status})`);
      touch();
      return { response, signal: controller.signal, stalled, touch, done };
    }
    throw new ServerError(`Downloading ${url} redirected too many times`);
  } catch (error) {
    done();
    controller.abort();
    throw error;
  }
}

async function checksum(ctx: ServerContext, url: string): Promise<string> {
  const download = await get(ctx, url);
  let text: string;
  try { text = await Promise.race([boundedText(download.response, 4096), download.stalled]); }
  catch (error) {
    if (error instanceof ServerError) throw error;
    throw new ServerError(`Could not download ${url}: ${failure(error)}`);
  } finally { download.done(); }
  const expected = text.trim().split(/\s+/)[0] ?? "";
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new ServerError(`${url} is not a SHA-256 checksum`);
  return expected;
}

const tooLarge = (limit: number) =>
  new ServerError(`The download is larger than ${Math.round(limit / 1048576)} MB, so it was not installed.`);

/** Hashes what passes through and fails once more than `limit` bytes have. */
function digest(hash: ReturnType<typeof createHash>, limit: number) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      size += chunk.length;
      if (size > limit)
        return next(tooLarge(limit));
      hash.update(chunk);
      next(null, chunk);
    },
  });
}

/** Shows progress, restarts the idle timer, and fails once more than `limit` compressed bytes arrive. */
function progress(ctx: ServerContext, total: number, touch: () => void, limit: number) {
  let seen = 0;
  let shown = -1;
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      touch();
      seen += chunk.length;
      if (seen > limit) return next(tooLarge(limit));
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
  const temporary = `${destination}.download-${randomUUID()}`;
  try {
    if (options.from) {
      const source = resolve(options.from);
      if (!existsSync(source)) throw new ServerError(`${source} does not exist`);
      say(ctx, `Installing ${source}`);
      const output = createWriteStream(temporary, { mode: 0o600, flags: "wx" });
      if (source.endsWith(".br")) await pipeline(createReadStream(source), createBrotliDecompress(), output);
      else await pipeline(createReadStream(source), output);
    } else {
      const name = target(ctx);
      const base = downloadBase(ctx, options.release);
      const expected = await checksum(ctx, `${base}/${name}.sha256`);
      const download = await get(ctx, `${base}/${name}.br`);
      say(ctx, `Downloading ${name} (${options.release ?? "latest"})`);
      const hash = createHash("sha256");
      const limit = ctx.limits?.bytes ?? MAX_EXECUTABLE_BYTES;
      try {
        await pipeline(
          Readable.fromWeb(download.response.body as import("node:stream/web").ReadableStream),
          progress(ctx, Number(download.response.headers.get("content-length")) || 0, download.touch, limit),
          createBrotliDecompress(),
          digest(hash, limit),
          createWriteStream(temporary, { mode: 0o600, flags: "wx" }),
          { signal: download.signal },
        );
      } catch (error) {
        if (download.signal.aborted && download.signal.reason instanceof ServerError) throw download.signal.reason;
        if (error instanceof ServerError) throw error;
        throw new ServerError(`Could not download ${base}/${name}.br: ${failure(error)}`);
      } finally { download.done(); }
      if (hash.digest("hex") !== expected)
        throw new ServerError("The download does not match its published checksum, so it was not installed. Try again.");
    }
    chmodSync(temporary, 0o700);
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
  const hasRelease = names.includes("--release");
  const { values, rest } = parseOptions(args, {
    valued: names.map((n) => n.slice(2)),
    booleans: hasRelease ? ["edge"] : [],
    allowUnknown: true,
    error: (message) => new ServerError(message),
  });
  if (values.edge && values.release) throw new ServerError("Use either --edge or --release, not both");
  if (values.edge) values.release = "edge";
  const own: Record<string, string> = {};
  const forward: string[] = [];
  for (const name of names) {
    const v = values[name.slice(2)];
    if (typeof v === "string") { own[name] = v; forward.push(name, v); }
  }
  return { own, rest, forward };
}

export async function start(ctx: ServerContext, args: string[]): Promise<number> {
  const { own, rest: other } = split(args, ["--email", "--data-dir"]);
  const { forward: initArgs, rest } = split(other, INIT_OPTIONS);
  const run = runner(ctx);
  const executable = executablePath(ctx);
  if (!existsSync(executable)) await install(ctx);
  const directory = dataDir(ctx, own["--data-dir"]);
  const pid = running(directory);
  if (pid) throw new ServerError(`The instance in ${directory} is already running (process ${pid})`);
  const data = ["--data-dir", directory];
  const fresh = !existsSync(join(directory, "instance.json"));
  if (fresh) {
    if ((await run(executable, ["init", ...initArgs, ...data])) !== 0) return 1;
  } else if (initArgs.length)
    throw new ServerError(`${directory} is already initialized; --origin, --listen and --port apply only to a new instance.`);
  let origin: string | undefined;
  try { origin = instanceOrigin(directory); } catch {}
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

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && isLoopback(url.hostname);
  } catch { return false; }
}

export async function upgrade(ctx: ServerContext, args: string[]): Promise<number> {
  const { own, rest } = split(args, ["--release", "--from", "--data-dir"]);
  if (rest.length) throw new ServerError(`Unknown option: ${rest[0]}`);
  const directory = dataDir(ctx, own["--data-dir"]);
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
