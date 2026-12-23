import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Agent, get } from "node:http";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileText } from "./file-lock.js";

export class ServerError extends Error {}

/** How long one health request may take. The first one opens the database. */
export const timing = { healthMs: 10_000 };
export const POLL_MS = 100;
/** How long a lock file may stay without a holder's name, which it has only while being written or replaced. */
const UNNAMED_MS = 5_000;

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** A process's command line and a start time that tells it from a later process with the same ID. */
function inspect(pid: number): { command: string; started: string } | undefined {
  try {
    if (process.platform === "linux") {
      // The name in parentheses can hold anything, so read the fields after it: state first, start time 20th.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z") return undefined;
      return { command: readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0$/, "").replaceAll("\0", " "), started: fields[19] ?? "" };
    }
    // The C locale would rewrite file names that are not plain ASCII, so use it for the date only.
    const line = execFileSync("ps", ["-ww", "-o", "lstart=,stat=,command=", "-p", String(pid)], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, LC_TIME: "C", LC_CTYPE: "UTF-8", TZ: "UTC" },
    });
    const [, started, state, command] = /^\s*(\w+ \w+ +\d+ [\d:]+ \d+) +(\S+) +(.*)$/s.exec(line.trimEnd()) ?? [];
    return started && command && !state?.startsWith("Z") ? { command, started } : undefined;
  } catch { return undefined; }
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) { return code(error) === "EPERM"; }
  // An exited process nobody waited for, common in containers, still accepts signal 0.
  try { return process.platform !== "linux" || !/^Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1) ?? ""); }
  catch { return false; }
}

/** Whether two paths name one folder, also through a symlink or, where the disk ignores case, in another case. */
function sameFolder(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const [one, two] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    return one.dev === two.dev && one.ino === two.ino;
  } catch { return false; }
}

/**
 * Whether a command line is `toolstile-server start` for this instance, as the CLI runs it: with --data-dir last.
 * Process lists do not separate arguments, so anything else could be another instance's server and does not match.
 */
export function servesInstance(command: string, directory: string): boolean {
  const given = /(?:^|[ /])toolstile-server[\w.-]* start (?:.*? )?--data-dir[= ](.*)$/s.exec(command)?.[1];
  return !!given && sameFolder(given, directory);
}

/** The process named in the instance's ownership file. */
export interface Owner {
  pid: number;
  /** `server`: this instance's server. `other`: something else is using the instance. `stale`: a process that does not look like Toolstile, most likely with the reused ID of a server that crashed. */
  kind: "server" | "other" | "stale";
}

const ownerFile = (directory: string) => join(directory, "pglite.owner");

export function owner(directory: string): Owner | undefined {
  let text: string | null;
  try { text = fileText(ownerFile(directory)); }
  catch (error) { throw new ServerError(`Could not read ${ownerFile(directory)}: ${(error as Error).message}`); }
  const pid = Number(text);
  if (!text || !Number.isSafeInteger(pid) || pid < 1 || !alive(pid)) return undefined;
  const command = inspect(pid)?.command;
  if (command !== undefined && servesInstance(command, directory)) return { pid, kind: "server" };
  return { pid, kind: command === undefined || /toolstile/i.test(command) ? "other" : "stale" };
}

/** Why an instance whose owner is not its own server cannot be used. */
export const blocked = (directory: string, { pid, kind }: Owner) =>
  new ServerError(
    kind === "stale"
      ? `${ownerFile(directory)} names process ${pid}, which does not look like a Toolstile server. A server that crashed probably left the file. If no server uses this instance, delete the file and try again.`
      : `The instance in ${directory} is in use by process ${pid}, which was not started with "npx toolstile server start". Stop it the way it was started, then try again.`,
  );

export interface Address { host: string; port: number }

/** Where the instance listens, from `instance.json`. */
export function address(directory: string): Address | undefined {
  try {
    const { host, port } = JSON.parse(fileText(join(directory, "instance.json")) ?? "{}") as Partial<Address>;
    return typeof host === "string" && Number.isInteger(port) ? { host, port: port! } : undefined;
  } catch { return undefined; }
}

const WILDCARDS: Record<string, string> = { "0.0.0.0": "127.0.0.1", "::": "::1" };

/** Asks the instance's own address, not its origin, which may be a reverse proxy that is not up. */
export async function health(directory: string): Promise<boolean> {
  const at = address(directory);
  if (!at) return false;
  return new Promise((done) => {
    // An agent of its own, unlike fetch or the global one, never uses the user's proxy settings.
    const request = get({
      host: WILDCARDS[at.host] ?? at.host, port: at.port, path: "/health", agent: new Agent(), signal: AbortSignal.timeout(timing.healthMs),
    }, (response) => {
      done(response.statusCode === 200);
      response.destroy();
    });
    request.on("error", () => done(false));
  });
}

/**
 * The process using the instance, if any. The server takes ownership of its database on its first request,
 * not when it starts, so ask it for one before believing that nothing runs.
 */
export async function findOwner(directory: string): Promise<Owner | undefined> {
  const found = owner(directory);
  if (found && found.kind !== "stale") return found;
  // The answer alone proves nothing: another instance or program may have this port. Only the ownership file counts.
  await health(directory);
  return owner(directory);
}

/** macOS lets a wildcard address and a specific one share a port, so also check whether anything answers there. */
export async function portInUse({ host, port }: Address): Promise<boolean> {
  const taken = await new Promise<boolean>((done) => {
    const probe = createServer();
    probe.once("error", (error) => done(code(error) === "EADDRINUSE"));
    probe.listen({ host, port }, () => probe.close(() => done(false)));
  });
  return taken || new Promise<boolean>((done) => {
    const socket = connect({ host: WILDCARDS[host] ?? host, port, timeout: 1_000 });
    const end = (answered: boolean) => { socket.destroy(); done(answered); };
    socket.once("connect", () => end(true)).once("error", () => end(false)).once("timeout", () => end(false));
  });
}

export const lockPath = (directory: string) => join(directory, "server.lock");

let self: string | undefined;

interface Holder { pid: number; foreground: boolean }
/** Released just now, or still being written: look again. */
const UNNAMED: Holder = { pid: 0, foreground: false };

function tryLock(directory: string, foreground: boolean): (() => void) | Holder {
  const path = lockPath(directory);
  self ??= inspect(process.pid)?.started ?? "";
  const mine = `${process.pid} ${randomUUID()} ${foreground ? "foreground" : "background"} ${self}`;
  try {
    writeFileSync(path, mine, { flag: "wx", mode: 0o600 });
    return () => { if (fileText(path) === mine) rmSync(path, { force: true }); };
  } catch (error) {
    if (code(error) !== "EEXIST") throw new ServerError(`Could not write ${path}: ${(error as Error).message}`);
  }
  const held = fileText(path);
  if (!held) return UNNAMED;
  const [id, , mode, ...started] = held.split(" ");
  const pid = Number(id);
  if (pid !== process.pid && alive(pid) && (inspect(pid)?.started ?? "") === started.join(" ")) return { pid, foreground: mode === "foreground" };
  // Its holder is gone. Move the file away and check it is the one just read, so a lock taken meanwhile survives.
  const aside = `${path}.${randomUUID()}`;
  try {
    renameSync(path, aside);
    if (fileText(aside) !== held) linkSync(aside, path);
  } catch {}
  rmSync(aside, { force: true });
  return UNNAMED;
}

/**
 * Lets one `start`, `stop` or `upgrade` at a time work on an instance. Returns early, without the lock, when the
 * instance's server answers while another command holds it: `start --foreground` does for as long as it runs.
 * With `unanswered`, a foreground server that does not answer is returned too, so it can be stopped.
 */
export async function claim(
  directory: string,
  options: { waiting: (pid: number) => void; limitMs?: number; foreground?: boolean; unanswered?: boolean },
): Promise<{ release: () => void; owner?: Owner }> {
  const started = Date.now();
  let unnamed: number | undefined;
  let told = false;
  for (;;) {
    const lock = tryLock(directory, options.foreground === true);
    if (typeof lock === "function") return { release: lock };
    if (lock.pid) {
      unnamed = undefined;
      const answers = await health(directory);
      if (answers || (options.unanswered && lock.foreground && Date.now() - started > timing.healthMs)) {
        const found = owner(directory);
        if (found?.kind === "server") return { release: () => {}, owner: found };
      }
      if (!told) { told = true; options.waiting(lock.pid); }
    } else unnamed ??= Date.now();
    if (unnamed !== undefined && Date.now() - unnamed > UNNAMED_MS)
      throw new ServerError(`${lockPath(directory)} was left by a command that crashed. Delete it, then try again.`);
    if (options.limitMs !== undefined && Date.now() - started > options.limitMs)
      throw new ServerError(`Another toolstile server command${lock.pid ? ` (process ${lock.pid})` : ""} is still working on ${directory}. Wait for it or stop it, then try again.`);
    await sleep(POLL_MS);
  }
}

export const logPath = (directory: string) => join(directory, "server.log");

/** A new log only the user can read, since it holds the setup link. Keeps the one before it, so logs do not pile up. */
export function openLog(directory: string): number {
  const path = logPath(directory);
  try {
    renameSync(path, `${path}.previous`);
    chmodSync(`${path}.previous`, 0o600);
  } catch (error) { if (code(error) !== "ENOENT") throw error; }
  return openSync(path, "ax", 0o600);
}
