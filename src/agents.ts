import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { atomicWrite, fileText, isEditable, utf8Text, withFileLock } from "./file-lock.js";
import { canonical, isObject, jsonIndent } from "./json.js";
import { parseConfig } from "./parse.js";
import { CLIENT_NAMES, type TargetFormat, userTargets } from "./sources.js";
import { stateDir } from "./state.js";
import { tomlStatements } from "./toml.js";
import type { ClientId } from "./types.js";

const ENTRY = "toolstile";

export interface Target {
  client: ClientId;
  name: string;
  path: string;
  format: TargetFormat;
  detected: boolean;
  /** Where the original of an edited TOML config is copied first. */
  backups: string;
}

interface TargetEnv {
  home: string;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
}

export const targets = (opts: TargetEnv): Target[] =>
  userTargets(opts).map(({ client, path, format, folders }) => ({
    client,
    name: CLIENT_NAMES[client],
    path,
    format,
    detected: existsSync(path) || folders.some(existsSync),
    backups: join(stateDir(opts), "backups"),
  }));

export function proxyCommand(client: ClientId, version: string, platform: NodeJS.Platform) {
  const args = ["-y", `toolstile@${version}`, "mcp", "proxy", "--agent", client];
  return platform === "win32" ? { command: "cmd", args: ["/c", "npx", ...args] } : { command: "npx", args };
}

export function isProxyEntry(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const { args: list, command } = value as { args?: unknown; command?: unknown };
  const args = Array.isArray(command) ? command : list;
  return Array.isArray(args) && args.some((a) => typeof a === "string" && /^toolstile(@|$)/.test(a)) && args.includes("proxy");
}

export class ManualEditError extends Error {
  constructor(
    readonly target: Target,
    reason: string,
    readonly snippet: string,
  ) {
    super(reason);
    this.name = "ManualEditError";
  }
}

const serversKey = (format: TargetFormat) => (format === "vscode" ? "servers" : format === "opencode" ? "mcp" : "mcpServers");

function jsonEntry(target: Target, command: { command: string; args: string[] }) {
  if (target.format === "opencode") return { type: "local", command: [command.command, ...command.args] };
  return target.format === "vscode" || target.client === "claude-code" ? { type: "stdio", ...command } : command;
}

const tomlEntry = (command: { command: string; args: string[] }) =>
  `[mcp_servers.${ENTRY}]\ncommand = ${JSON.stringify(command.command)}\nargs = [${command.args.map((a) => JSON.stringify(a)).join(", ")}]\n`;

/** Removes a server's tables, or puts `replacement` in their place. Every other line is kept as it is, except one blank line beside a removed table. */
export function withoutTomlTable(text: string, server = ENTRY, replacement?: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const fresh = replacement?.replace(/\n*$/, "\n").replace(/\n/g, eol);
  const blocks: { start: number; end: number }[] = [];
  let inside = false;
  for (const { start, end, table } of tomlStatements(text)) {
    if (table) inside = table[0] === "mcp_servers" && table[1] === server;
    if (!inside) continue;
    if (table) blocks.push({ start, end });
    else blocks[blocks.length - 1]!.end = end;
  }
  if (!blocks.length) return fresh === undefined ? text : `${text}${text && !text.endsWith("\n") ? eol : ""}${text && eol}${fresh}`;

  const blankBefore = /(^|\n)[ \t]*\r?\n$/;
  let out = "";
  let at = 0;
  for (const [i, block] of blocks.entries()) {
    out += text.slice(at, block.start);
    at = block.end;
    if (i === 0 && fresh !== undefined) { out += fresh; continue; }
    const blankAfter = /^[ \t]*\r?\n/.exec(text.slice(at))?.[0];
    if (at >= text.length) out = out.replace(blankBefore, "$1");
    else if (blankAfter && (!out || blankBefore.test(out))) at += blankAfter.length;
  }
  return out + text.slice(at);
}

/** Whether two versions of a TOML config differ only in the toolstile server, which must be `command` in the second or gone when it is null. */
export function onlyEntryChanged(before: unknown, after: unknown, command: { command: string; args: string[] } | null): boolean {
  const split = (doc: unknown) => {
    const { mcp_servers: servers = {}, ...rest } = doc as Record<string, unknown>;
    const { [ENTRY]: entry, ...others } = servers as Record<string, unknown>;
    return { entry, rest: canonical([rest, others]) };
  };
  const next = split(after);
  return split(before).rest === next.rest && (command ? canonical(next.entry) === canonical(command) : next.entry === undefined);
}

export function readEntry(target: Target): unknown {
  const text = fileText(target.path);
  if (!text?.trim()) return undefined;
  try {
    const data = parseConfig(target.path, text);
    if (!isObject(data)) return undefined;
    const section = data[target.format === "toml" ? "mcp_servers" : serversKey(target.format)];
    return isObject(section) ? section[ENTRY] : undefined;
  } catch {
    return undefined;
  }
}

type WriteResult = "added" | "updated" | "replaced" | "removed" | "unchanged";

const outcome = (command: unknown, existing: unknown): WriteResult =>
  !command ? "removed" : existing === undefined ? "added" : isProxyEntry(existing) ? "updated" : "replaced";

export const writeEntry = (target: Target, command: { command: string; args: string[] } | null): WriteResult =>
  withFileLock(target.path, () => writeEntryLocked(target, command));

function writeTomlEntry(target: Target, command: { command: string; args: string[] } | null): WriteResult {
  const refuse = (reason: string) => new ManualEditError(target, reason, command ? tomlEntry(command) : "");
  const raw = existsSync(target.path) ? readFileSync(target.path) : Buffer.alloc(0);
  const text = utf8Text(raw);
  if (text === null) throw refuse("it is not valid UTF-8");
  let before: Record<string, unknown>;
  try { before = parseConfig(target.path, text) as Record<string, unknown>; }
  catch { throw refuse("its TOML could not be parsed"); }
  const servers = before.mcp_servers ?? {};
  if (!isObject(servers)) throw refuse("its mcp_servers setting is not a table");
  const existing = servers[ENTRY];
  if (command ? canonical(existing) === canonical(command) : existing === undefined || !isProxyEntry(existing)) return "unchanged";

  const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
  const next = bom + withoutTomlTable(text.slice(bom.length), ENTRY, command ? tomlEntry(command) : undefined);
  let after: unknown;
  try { after = next === text ? undefined : parseConfig(target.path, next); } catch {}
  if (after === undefined) throw refuse("its toolstile server is written in a form setup cannot edit");
  if (!onlyEntryChanged(before, after, command))
    throw refuse("setup could not edit its toolstile server without changing something else");
  if (raw.length) {
    const folder = join(target.backups, new Date().toISOString().replace(/[:.]/g, "-"));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    atomicWrite(join(folder, `${target.client}-${basename(target.path)}`), raw, 0o600);
  }
  if ((fileText(target.path) ?? "") !== text) throw new Error("The agent config changed; run setup again.");
  atomicWrite(target.path, next);
  return outcome(command, existing);
}

function writeEntryLocked(target: Target, command: { command: string; args: string[] } | null): WriteResult {
  if (target.format === "toml") return writeTomlEntry(target, command);
  const text = fileText(target.path) ?? "";
  const key = serversKey(target.format);
  const entry = command ? jsonEntry(target, command) : undefined;
  const snippet = entry ? JSON.stringify({ [key]: { [ENTRY]: entry } }, null, 2) : "";
  let data: unknown;
  try { data = parseConfig(target.path, text); }
  catch { throw new ManualEditError(target, "its JSON could not be parsed", snippet); }
  if (!isObject(data))
    throw new ManualEditError(target, "it is not a JSON object", snippet);
  const servers = isObject(data[key]) ? data[key] : {};
  const existing = servers[ENTRY];
  if (entry ? JSON.stringify(existing) === JSON.stringify(entry) : existing === undefined || !isProxyEntry(existing))
    return "unchanged";
  if (!isEditable(target.path)) throw new ManualEditError(target, "it is not valid UTF-8", snippet);
  try { JSON.parse(text || "{}"); }
  catch { throw new ManualEditError(target, "it contains comments", snippet); }
  if (entry) servers[ENTRY] = entry;
  else delete servers[ENTRY];
  data[key] = servers;
  if ((fileText(target.path) ?? "") !== text) throw new Error("The agent config changed; run setup again.");
  atomicWrite(target.path, `${JSON.stringify(data, null, jsonIndent(text))}\n`);
  return outcome(entry, existing);
}
