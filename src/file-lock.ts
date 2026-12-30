import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** The text of a file that is to be edited, or null when it is not valid UTF-8, since writing it back would change those bytes. */
export function utf8Text(raw: Buffer): string | null {
  const text = raw.toString("utf8");
  return Buffer.from(text).equals(raw) ? text : null;
}

function fileBytes(path: string): Buffer | null {
  try { return readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export const fileText = (path: string): string | null => fileBytes(path)?.toString("utf8") ?? null;

/** Whether a file can be edited as text; one that does not exist yet can. */
export function isEditable(path: string): boolean {
  const raw = fileBytes(path);
  return raw === null || utf8Text(raw) !== null;
}

/**
 * Writes to a temporary file and renames it over the target, following symlinks so the link itself is kept.
 * The temporary file gets `mode` when given, else the target's current mode (0o600 for a new file).
 */
export function atomicWrite(link: string, text: string | Uint8Array, mode?: number): void {
  let path = link;
  let perm = mode ?? 0o600;
  try {
    path = realpathSync(link);
    if (mode === undefined) perm = statSync(path).mode & 0o777;
  } catch {
    mkdirSync(dirname(path), mode === undefined ? { recursive: true } : { recursive: true, mode: 0o700 });
  }
  const temp = `${path}.toolstile-${process.pid}-${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: perm });
    chmodSync(temp, perm);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Fail closed rather than steal a lock from a possibly live command. */
export function withFileLock<T>(path: string, run: () => T, dirMode?: number): T {
  mkdirSync(dirname(path), dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  let canonical: string;
  try { canonical = realpathSync(path); }
  catch { canonical = resolve(realpathSync(dirname(path)), path.split(/[\\/]/).pop()!); }
  const lock = `${canonical}.toolstile-lock`;
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(`Another command is updating ${path}. Retry when it finishes. If it crashed, remove ${lock}.`);
    throw error;
  }
  try { return run(); }
  finally { rmSync(lock, { recursive: true }); }
}

export function writeText(link: string, text: string, expected?: string) {
  return withFileLock(link, () => {
    if (expected !== undefined && fileText(link) !== expected)
      throw new Error("The config changed while it was being edited; run the command again.");
    atomicWrite(link, text);
  });
}

/** `mode`, when given, is set on the temporary file before it replaces `link`, so the content is never readable with looser permissions. */
export const updateText = (link: string, update: (text: string | null) => string | null, mode?: number): boolean =>
  withFileLock(link, () => {
    const next = update(fileText(link));
    if (next === null) return false;
    if (!isEditable(link)) throw new Error(`${link} is not valid UTF-8, so it was not changed.`);
    atomicWrite(link, next, mode);
    return true;
  });
