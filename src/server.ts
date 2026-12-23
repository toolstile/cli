import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createBrotliDecompress } from "node:zlib";
import { boundedText } from "./bounds.js";
import { shellQuote } from "./checks.js";
import { fileText } from "./file-lock.js";
import { parseOptions } from "./flags.js";
import {
  type Address, address, alive, blocked, claim, findOwner, health, logPath, openLog, owner, type Owner, POLL_MS, portInUse, ServerError,
} from "./instance.js";
import type { Style } from "./report.js";
import { instanceOrigin, isLoopback, localDataDir, secureScheme } from "./servers.js";

const RELEASES = "https://github.com/toolstile/toolstile/releases";
const PLATFORMS = ["darwin-arm64", "linux-arm64", "linux-x64"];
const NAME = "toolstile-server";
/** Largest toolstile-server executable a download may decompress to, so a crafted archive cannot fill the disk. */
export const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024;
/** How long a download may wait for a response, or for more data, before it gives up. */
export const DOWNLOAD_IDLE_MS = 60_000;
/** How long the server may take to answer once its migrations are done, and how long those may take. */
const START_MS = 120_000;
const MIGRATE_MS = 600_000;
/**
 * Longer than the server ever takes to stop: it gives up on closing after 25 seconds, and one that is still
 * waiting to print its address does not exit until a minute after it started.
 */
const STOP_MS = 75_000;
/** How often to say what is taking long. */
const STILL_MS = 10_000;
/** How long `stop` and `upgrade` wait for another command on the same instance: longer than a stop takes. */
const CLAIM_MS = 90_000;
/** How long the server may take to print that it listens, and its setup link, once it answers. */
const LINK_MS = 5_000;

export interface ServerContext {
  home: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  arch: string;
  fetch: typeof fetch;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  style: Style;
  run?: (file: string, args: string[]) => Promise<number>;
  /** Overrides MAX_EXECUTABLE_BYTES, DOWNLOAD_IDLE_MS, START_MS and STOP_MS. */
  limits?: { bytes?: number; idleMs?: number; startMs?: number; stopMs?: number };
}

export { ServerError } from "./instance.js";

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

/** The server skips its graceful shutdown when CI or TEST is set, and then cannot close its database when stopped. */
function serverEnv() {
  const { CI: _, TEST: __, ...env } = process.env;
  return env;
}

const say = (ctx: ServerContext, text = "") => ctx.stderr.write(`${text}\n`);

function runner(ctx: ServerContext) {
  return ctx.run ?? ((file: string, args: string[]) =>
    new Promise<number>((done, fail) => {
      const child = spawn(file, args, { stdio: "inherit", detached: true, env: serverEnv() });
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

/** A command to print, naming the instance unless it is the default one. */
function hint(ctx: ServerContext, directory: string, action: string) {
  const usual = directory === dataDir({ home: ctx.home, env: {} });
  return `npx toolstile server ${action}${usual ? "" : ` --data-dir ${shellQuote(directory)}`}`;
}

const waiting = (ctx: ServerContext) => (pid: number) =>
  say(ctx, `Waiting for another toolstile server command (process ${pid}) to finish...`);

export async function start(ctx: ServerContext, args: string[]): Promise<number> {
  const foreground = args.includes("--foreground");
  const { own, rest: other } = split(args.filter((arg) => arg !== "--foreground"), ["--email", "--data-dir"]);
  const { own: init, forward: initArgs, rest } = split(other, INIT_OPTIONS);
  const directory = dataDir(ctx, own["--data-dir"]);
  const existed = existsSync(directory);
  try { mkdirSync(directory, { recursive: true, mode: 0o700 }); }
  catch (error) { throw new ServerError(`Could not create ${directory}: ${(error as Error).message}`); }
  const take = () => claim(directory, { waiting: waiting(ctx), foreground, unanswered: true });
  let held = await take();
  try {
    const fresh = !existsSync(join(directory, "instance.json"));
    if (!fresh && initArgs.length)
      throw new ServerError(`${directory} is already initialized; --origin, --listen and --port apply only to a new instance.`);
    for (;;) {
      const current = held.owner ?? (await findOwner(directory));
      if (current && (current.kind !== "server" || (await answering(ctx, directory, current.pid))))
        return alreadyRunning(ctx, directory, current, { foreground, email: own["--email"] });
      if (!held.owner) break;
      // Another command held the lock for that server, which has exited since: take the lock before going on.
      held = await take();
    }

    // Check before init, so a taken port does not leave a new instance tied to it.
    const at = fresh ? { host: init["--listen"] ?? "127.0.0.1", port: Number(init["--port"] ?? 4310) } : address(directory);
    if (at && at.port > 0 && at.port < 65536 && (await portInUse(at))) throw portTaken(at, fresh, directory);

    const run = runner(ctx);
    const executable = resolve(executablePath(ctx));
    if (!existsSync(executable)) await install(ctx);
    const data = ["--data-dir", directory];
    if (fresh && (await run(executable, ["init", ...initArgs, ...data])) !== 0) return 1;
    let origin: string | undefined;
    try { origin = instanceOrigin(directory); } catch {}
    const loopback = origin !== undefined && isLoopbackOrigin(origin);
    if (own["--email"]) {
      if ((await run(executable, ["bootstrap", own["--email"], ...data])) !== 0) return 1;
      say(ctx, ctx.style.dim("Open the invitation link once the server is running, then create your account."));
    }
    const connect = origin && `Connect Claude Code: claude mcp add --transport http toolstile ${shellQuote(`${origin}/mcp`)}`;
    const account = fresh && !loopback && !own["--email"]
      && `No account exists yet. To create one, stop the server and start it with your email address:\n  ${hint(ctx, directory, "stop")}\n  ${hint(ctx, directory, "start")} --email you@example.com`;
    const command = ["start", ...rest, ...data];
    if (foreground) {
      if (account) say(ctx, account);
      if (connect && !(fresh && loopback)) say(ctx, connect);
      return await run(executable, command);
    }

    const { announced, link } = await launch(ctx, executable, command, directory, loopback);
    const print = (text: string) => ctx.stdout.write(`${text}\n`);
    print(`\nToolstile is running at ${origin ?? "the address in instance.json"}\n`);
    if (link) print(`Finish setup (link works once, expires in 15 minutes):\n  ${link}\n`);
    else if (loopback && !announced) print(missingLink());
    if (connect) print(`${connect}\n`);
    if (account) print(`${account}\n`);
    print(`Stop it:  ${hint(ctx, directory, "stop")}\nLog:      ${logPath(directory)}`);
    return 0;
  } finally {
    held.release();
    // Nothing was set up, so leave no empty folder behind.
    if (!existed) try { rmdirSync(directory); } catch {}
  }
}

/**
 * Waits for a server that is still starting, or still shutting down after an earlier stop. Returns whether
 * it answers; false means it has exited.
 */
async function answering(ctx: ServerContext, directory: string, pid: number): Promise<boolean> {
  const still = progressNote(ctx, `Waiting for the server that is already there (process ${pid}) to answer or exit`);
  for (const started = Date.now(); alive(pid); await sleep(POLL_MS)) {
    if (await health(directory)) return true;
    if (Date.now() - started > stopMs(ctx))
      throw new ServerError(`The server for ${directory} is running (process ${pid}) but has not answered for ${stopMs(ctx) / 1000} seconds. Wait for it, or stop it and start it again: ${hint(ctx, directory, "stop")}`);
    still();
  }
  return false;
}

/** Repeats a note about something slow, with the time it has taken so far. */
function progressNote(ctx: ServerContext, text: string) {
  const started = Date.now();
  let told = 0;
  return () => {
    const waited = Date.now() - started;
    if (waited - told < STILL_MS) return;
    told = waited;
    say(ctx, `${text}, ${Math.round(waited / 1000)} seconds so far.`);
  };
}

function alreadyRunning(ctx: ServerContext, directory: string, current: Owner, asked: { foreground: boolean; email?: string }): number {
  if (current.kind !== "server") throw blocked(directory, current);
  const stop = hint(ctx, directory, "stop");
  if (asked.email)
    throw new ServerError(`The instance in ${directory} is running (process ${current.pid}), and an invitation can only be made while it is stopped. Run: ${stop}\nThen run this command again.`);
  if (asked.foreground)
    throw new ServerError(`The instance in ${directory} is already running (process ${current.pid}). Stop it first: ${stop}`);
  let origin: string | undefined;
  try { origin = instanceOrigin(directory); } catch {}
  ctx.stdout.write(`Toolstile is already running${origin ? ` at ${origin}` : ""} (process ${current.pid})\n\nStop it:  ${stop}\n`);
  // Only the last start's link works, and it may have expired or been used, so do not repeat it.
  if (fileText(logPath(directory))?.includes("/auth/setup#"))
    ctx.stdout.write("If you still need a setup link, stop the server and start it again to get a new one.\n");
  return 0;
}

function portTaken({ host, port }: Address, fresh: boolean, directory: string) {
  return new ServerError(
    `Port ${port} on ${host} is already in use by another program, so the server was not started. Stop that program, or ${
      fresh ? "choose another port with --port." : `change "port" and "origin" in ${join(directory, "instance.json")}.`}`,
  );
}

/** The server prints its link after it reaches its own address, which it cannot do through a proxy. */
function missingLink() {
  const proxied = ["http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"].some((name) => process.env[name]);
  return `The server has not printed a setup link. If this instance has no account yet, ${
    proxied ? "stop the server, set NO_PROXY=127.0.0.1,localhost so it can reach itself without your proxy, and start it again." : "look for the link in the log, or stop the server and start it again to get a new one."}\n`;
}

/** What the server prints once it listens, and what it prints when it can reach itself: its address and any setup link. */
const LISTENING = /\bListening on\b/;
const ANNOUNCED = /^Toolstile is running at /m;
const SETUP_LINK = /^\s*(https?:\/\/\S+\/auth\/setup#[\w-]+)$/m;
/** Not worth showing for a failed start: stack traces, source excerpts, and an address and link that do not work. */
const NOISE = /^\s*(at |\d+ \||\^|Toolstile is running at |Finish setup|\S+\/auth\/setup#|Then connect |claude mcp add )/;

/** The end of a failed start's output. */
export function usefulOutput(log: string): string {
  const lines = log.split("\n").map((line) => line.trimEnd());
  return lines.filter((line) => line && !NOISE.test(line)).slice(-12).map((line) => `  ${line.slice(0, 300)}`).join("\n");
}

/**
 * Starts the server in its own session, with its output in the log, and waits until it answers. Returns whether it
 * announced its address, and its setup link if any. If it does not come up, or the user interrupts, it is stopped again.
 */
async function launch(ctx: ServerContext, executable: string, args: string[], directory: string, loopback: boolean): Promise<{ announced: boolean; link?: string }> {
  let log: number;
  try { log = openLog(directory); }
  catch (error) { throw new ServerError(`Could not write ${logPath(directory)}: ${(error as Error).message}`); }
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  for (const signal of signals) process.on(signal, interrupt);
  try {
    say(ctx, "Starting the server...");
    const child = spawn(executable, args, { detached: true, stdio: ["ignore", log, log], cwd: directory, env: serverEnv() });
    let ended: string | undefined;
    child.once("error", (error) => { ended = `could not be run (${error.message})`; });
    child.once("exit", (code, signal) => { ended ??= signal ? `was ended by ${signal}` : `exited with code ${code}`; });
    const output = () => fileText(logPath(directory)) ?? "";
    const fail = (reason: string) => {
      const shown = usefulOutput(output());
      return new ServerError(`${reason}${shown ? ` Its last output:\n\n${shown}\n` : ""}\nFull log: ${logPath(directory)}`);
    };
    const still = progressNote(ctx, "Still starting");
    let limit = MIGRATE_MS;
    let from = Date.now();
    let migrated = false;
    let answered: number | undefined;
    let announced = false;
    for (;;) {
      if (ended) throw fail(`The server did not start: it ${ended}.`);
      if (interrupted || Date.now() - from > limit) {
        child.kill("SIGTERM");
        const gone = await exited(ctx, () => ended !== undefined);
        const left = gone ? "" : ` Process ${child.pid} is still shutting down.`;
        if (interrupted) throw new ServerError(`Interrupted, so the server was ${gone ? "stopped" : "asked to stop"}.${left}`);
        throw fail(`The server did not answer within ${limit / 1000} seconds, so it was ${gone ? "stopped" : "asked to stop"}.${left}`);
      }
      still();
      const text = output().replaceAll("\r", "");
      if (!migrated && text.includes("Migrations applied")) {
        migrated = true;
        answered = undefined;
        from = Date.now();
        limit = ctx.limits?.startMs ?? START_MS;
      }
      // Another program could answer on this address, so the database must belong to the process just started.
      const up = (await health(directory)) && owner(directory)?.pid === child.pid;
      answered = up ? (answered ?? Date.now()) : undefined;
      // It holds the database while it migrates too, so also wait for it to say that it listens. If it never
      // does, still being up after a while is enough: one that could not listen has exited by then.
      if (up && !ended) {
        const link = SETUP_LINK.exec(text)?.[1];
        // The link follows the address in the same write, so one more look is enough to know there is none.
        const complete = !loopback || link !== undefined || announced;
        announced = ANNOUNCED.test(text);
        if ((LISTENING.test(text) && complete) || (migrated && Date.now() - answered! > LINK_MS)) {
          child.unref();
          return { announced, link };
        }
      }
      await sleep(POLL_MS);
    }
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
    closeSync(log);
  }
}

const stopMs = (ctx: ServerContext) => ctx.limits?.stopMs ?? STOP_MS;

async function exited(ctx: ServerContext, gone: () => boolean): Promise<boolean> {
  const started = Date.now();
  const still = progressNote(ctx, "Still waiting for the server to finish, which can take a little over a minute");
  while (!gone()) {
    if (Date.now() - started > stopMs(ctx)) return false;
    still();
    await sleep(POLL_MS);
  }
  return true;
}

export async function stop(ctx: ServerContext, args: string[]): Promise<number> {
  const { own, rest } = split(args, ["--data-dir"]);
  if (rest.length) throw new ServerError(`Unknown option: ${rest[0]}`);
  const directory = dataDir(ctx, own["--data-dir"]);
  const none = () => { say(ctx, `No Toolstile server is running for ${directory}.`); return 0; };
  if (!existsSync(directory)) return none();
  const held = await claim(directory, { waiting: waiting(ctx), limitMs: CLAIM_MS, unanswered: true });
  try {
    const current = held.owner ?? (await findOwner(directory));
    if (!current || current.kind === "stale") return none();
    if (current.kind !== "server") throw blocked(directory, current);
    const { pid } = current;
    say(ctx, `Stopping the server (process ${pid})...`);
    try { process.kill(pid, "SIGTERM"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH")
        throw new ServerError(`Could not stop process ${pid}: ${(error as Error).message}`);
    }
    // Never SIGKILL: it can damage the database.
    if (!(await exited(ctx, () => !alive(pid))))
      throw new ServerError(`The server (process ${pid}) is still running ${stopMs(ctx) / 1000} seconds after it was asked to stop. It was not killed, because that can damage its database. Try again in a moment.`);
    say(ctx, "The server has stopped.");
    // The server removes this file as the last step of closing its database.
    if (fileText(join(directory, "pglite.owner")) === String(pid))
      say(ctx, "It ran out of time while closing its database. The next start will recover it.");
    return 0;
  } finally { held.release(); }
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
  // Without the folder there is no instance to keep others away from.
  if (!existsSync(directory)) return upgradeInstance(ctx, own, directory);
  const held = await claim(directory, { waiting: waiting(ctx), limitMs: CLAIM_MS, unanswered: true });
  try { return await upgradeInstance(ctx, own, directory, held.owner); }
  finally { held.release(); }
}

async function upgradeInstance(ctx: ServerContext, own: Record<string, string>, directory: string, known?: Owner): Promise<number> {
  const current = known ?? (await findOwner(directory));
  if (current?.kind === "server")
    throw new ServerError(`Stop the server first (process ${current.pid}), then upgrade: ${hint(ctx, directory, "stop")}`);
  if (current) throw blocked(directory, current);
  const executable = executablePath(ctx);
  const initialized = existsSync(join(directory, "instance.json"));
  if (!existsSync(executable)) {
    if (initialized)
      throw new ServerError(`toolstile-server is not installed here, so ${directory} cannot be backed up first. Back it up with the executable that runs it, then use: npx toolstile server install`);
    await install(ctx, { release: own["--release"], from: own["--from"] });
    return 0;
  }
  const installed = await capture(executable, ["version"]).catch(() => "unknown");
  if (initialized) {
    const backup = join(serverHome(ctx), "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-${installed.replace(/[^\w.-]/g, "_")}`);
    mkdirSync(join(serverHome(ctx), "backups"), { recursive: true, mode: 0o700 });
    if ((await runner(ctx)(executable, ["backup", backup, "--data-dir", directory])) !== 0)
      throw new ServerError("The backup failed, so nothing was upgraded.");
    say(ctx, `Backed up the instance to ${backup}`);
  }
  const next = await install(ctx, { release: own["--release"], from: own["--from"] });
  say(ctx, `Upgraded ${installed} → ${next}. The previous executable is ${executable}.previous; start the server to apply migrations.`);
  return 0;
}

export function uninstall(ctx: ServerContext): number {
  const executable = executablePath(ctx);
  if (!existsSync(executable)) { say(ctx, "toolstile-server is not installed."); return 0; }
  rmSync(executable, { force: true });
  rmSync(`${executable}.previous`, { force: true });
  say(ctx, `Removed ${executable}. Instance data and backups were kept.`);
  const directory = dataDir(ctx);
  if (owner(directory)?.kind === "server") say(ctx, `The server is still running. Stop it: ${hint(ctx, directory, "stop")}`);
  return 0;
}

export async function passthrough(ctx: ServerContext, args: string[]): Promise<number> {
  const executable = executablePath(ctx);
  if (!existsSync(executable)) throw new ServerError("toolstile-server is not installed. Run: npx toolstile server install");
  return runner(ctx)(executable, args);
}
