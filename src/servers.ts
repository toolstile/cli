import { homedir } from "node:os";
import { join } from "node:path";
import { fileText } from "./file-lock.js";

/** A failure explained to the user; exits 1 without a stack trace. */
export class UserError extends Error {}

export const DEFAULT_SERVER = "https://app.toolstile.com";
export const DEFAULT_LOCAL_SERVER = "http://127.0.0.1:4310";

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
export const isLoopback = (hostname: string) => LOOPBACK.test(hostname);
export const secureScheme = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname));

function safeUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return !url.username && !url.password && secureScheme(url) ? url : undefined;
  } catch { return undefined; }
}

export function gatewayUrl(value: unknown): string | undefined {
  const url = safeUrl(value);
  return url && !url.search && !url.hash ? url.href : undefined;
}

export function signInUrl(value: unknown, server: string): URL | undefined {
  const url = safeUrl(value);
  return url?.origin === server ? url : undefined;
}

const cloudGateway = (url: URL) =>
  url.protocol === "https:" && !url.port && (url.hostname === "toolstile.com" || url.hostname.endsWith(".toolstile.com"));

/**
 * The MCP endpoint an agent's token is sent to. A server may only point agents at its own origin;
 * Toolstile Cloud may also point them at an HTTPS host under toolstile.com. Anything else falls back to `<server>/mcp`.
 */
export function gatewayFor(server: string, reported: unknown): string {
  const href = gatewayUrl(reported);
  if (href) {
    const url = new URL(href);
    if (url.origin === server || (server === DEFAULT_SERVER && cloudGateway(url))) return href;
  }
  return `${server}/mcp`;
}

export function normalizeServer(value: string, source = "--server"): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new UserError(`${source} must be a URL, for example ${DEFAULT_SERVER}`); }
  if (url.username || url.password) throw new UserError(`${source} must not contain a user name or password`);
  if (!secureScheme(url))
    throw new UserError(`${source} must use https:// (http:// only works for localhost, 127.0.0.0/8 and [::1])`);
  return url.origin;
}

interface LocalEnv {
  home?: string;
  env?: Record<string, string | undefined>;
}

/** `TOOLSTILE_DATA_DIR`, else `~/.local/share/toolstile`. */
export const localDataDir = ({ home = homedir(), env = process.env }: LocalEnv = {}) =>
  env.TOOLSTILE_DATA_DIR || join(home, ".local", "share", "toolstile");

/** Reads `origin` from `instance.json`; throws SyntaxError on invalid JSON or TypeError on non-string origin. */
export function instanceOrigin(directory: string): string | undefined {
  const text = fileText(join(directory, "instance.json"));
  if (text === null) return undefined;
  const origin = (JSON.parse(text) as { origin?: unknown } | null)?.origin;
  if (origin === undefined) return undefined;
  if (typeof origin !== "string") throw new TypeError("invalid origin");
  return origin;
}

/** Reads only `origin` from `instance.json` without quoting the file in errors. */
export function localServer(opts: LocalEnv = {}): string {
  const dir = localDataDir(opts);
  const path = join(dir, "instance.json");
  let origin: string | undefined;
  try { origin = instanceOrigin(dir); }
  catch (error) {
    const reason = error instanceof SyntaxError ? "is not valid JSON"
      : error instanceof TypeError ? "has no valid origin" : null;
    throw new UserError(reason ? `${path} ${reason}. Use --server <url> instead of --local.` : `Could not read ${path}. Use --server <url> instead of --local.`);
  }
  if (origin === undefined) return DEFAULT_LOCAL_SERVER;
  try { return normalizeServer(origin); }
  catch { throw new UserError(`${path} has no valid origin. Use --server <url> instead of --local.`); }
}

export interface ServerChoice {
  server?: string;
  local?: boolean;
}

export function serverFromEnv(env: Record<string, string | undefined>): { name: string; value: string } | undefined {
  if (env.TOOLSTILE_SERVER) return { name: "TOOLSTILE_SERVER", value: env.TOOLSTILE_SERVER };
  if (env.TOOLSTILE_URL) return { name: "TOOLSTILE_URL", value: env.TOOLSTILE_URL };
  return undefined;
}

export function chooseServer(opts: LocalEnv & { current: string }, choice: ServerChoice = {}): string {
  if (choice.server !== undefined && choice.local) throw new UserError("Use either --server or --local, not both.");
  if (choice.server !== undefined) return normalizeServer(choice.server);
  if (choice.local) return localServer(opts);
  const fromEnv = serverFromEnv(opts.env ?? process.env);
  return fromEnv ? normalizeServer(fromEnv.value, fromEnv.name) : opts.current;
}
