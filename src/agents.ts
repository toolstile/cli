import { existsSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { atomicWrite, fileText, withFileLock } from "./file-lock.js";
import { parseJsonc } from "./parse.js";
import { CLIENT_NAMES, type TargetFormat, userTargets } from "./sources.js";
import type { ClientId } from "./types.js";

export const ENTRY = "toolstile";

export interface Target {
  client: ClientId;
  name: string;
  path: string;
  format: TargetFormat;
  detected: boolean;
}

export interface TargetEnv {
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

export function writeText(link: string, text: string, expected?: string) {
  return withFileLock(link, () => {
    if (expected !== undefined && fileText(link) !== expected)
      throw new Error("The config changed while it was being edited; run the command again.");
    atomicWrite(link, text);
  });
}

export const updateText = (link: string, update: (text: string | null) => string) =>
  withFileLock(link, () => atomicWrite(link, update(fileText(link))));

const serversKey = (format: TargetFormat) => (format === "vscode" ? "servers" : format === "opencode" ? "mcp" : "mcpServers");

function jsonEntry(target: Target, command: { command: string; args: string[] }) {
  if (target.format === "opencode") return { type: "local", command: [command.command, ...command.args] };
  return target.format === "vscode" || target.client === "claude-code" ? { type: "stdio", ...command } : command;
}

const tomlEntry = (command: { command: string; args: string[] }) =>
  `[mcp_servers.${ENTRY}]\ncommand = ${JSON.stringify(command.command)}\nargs = [${command.args.map((a) => JSON.stringify(a)).join(", ")}]\n`;

export function withoutTomlTable(text: string, server = ENTRY, replacement?: string): string {
  const out: string[] = [];
  let skipping = false;
  const plain = (header: string) => header.replace(/\s+/g, "").replace(/"/g, "");
  const table = plain(`mcp_servers.${server}`);
  for (const line of text.split("\n")) {
    const header = line.match(/^\s*\[\s*([^\]]+?)\s*\]\s*(#.*)?$/)?.[1];
    if (header !== undefined) {
      const name = plain(header);
      skipping = name === table || name.startsWith(`${table}.`);
    }
    if (skipping && replacement !== undefined) {
      out.push(replacement.replace(/\n+$/, ""), "");
      replacement = undefined;
    }
    if (!skipping) out.push(line);
  }
  if (replacement !== undefined) {
    while (out.length && out[out.length - 1]!.trim() === "") out.pop();
    out.push(...(out.length ? [""] : []), replacement.replace(/\n+$/, ""), "");
  }
  return out.join("\n").replace(/\n{3,}$/, "\n\n");
}

export function readEntry(target: Target): unknown {
  const text = fileText(target.path);
  if (!text?.trim()) return undefined;
  try {
    if (target.format === "toml") return (parseToml(text) as { mcp_servers?: Record<string, unknown> }).mcp_servers?.[ENTRY];
    const data = parseJsonc(text) as Record<string, Record<string, unknown> | undefined>;
    return data?.[serversKey(target.format)]?.[ENTRY];
  } catch {
    return undefined;
  }
}

export type WriteResult = "added" | "updated" | "replaced" | "removed" | "unchanged";

const outcome = (command: unknown, existing: unknown): WriteResult =>
  !command ? "removed" : existing === undefined ? "added" : isProxyEntry(existing) ? "updated" : "replaced";

export const writeEntry = (target: Target, command: { command: string; args: string[] } | null): WriteResult =>
  withFileLock(target.path, () => writeEntryLocked(target, command));

function writeEntryLocked(target: Target, command: { command: string; args: string[] } | null): WriteResult {
  const text = fileText(target.path) ?? "";
  if (target.format === "toml") {
    let current: Record<string, unknown> | undefined;
    try { current = (parseToml(text) as { mcp_servers?: Record<string, unknown> }).mcp_servers; }
    catch { throw new ManualEditError(target, "its TOML could not be parsed", command ? tomlEntry(command) : ""); }
    const existing = current?.[ENTRY];
    if (!command && (existing === undefined || !isProxyEntry(existing))) return "unchanged";
    let next = withoutTomlTable(text);
    if (command) next = `${next.replace(/\s*$/, "")}${next.trim() ? "\n\n" : ""}${tomlEntry(command)}`;
    let parsed: unknown;
    try { parsed = (parseToml(next) as { mcp_servers?: Record<string, unknown> }).mcp_servers?.[ENTRY]; }
    catch { parsed = null; }
    if (command ? !isProxyEntry(parsed) : parsed !== undefined)
      throw new ManualEditError(target, "its toolstile server is written in a form setup cannot edit", command ? tomlEntry(command) : "");
    if (next === text) return "unchanged";
    if ((fileText(target.path) ?? "") !== text) throw new Error("The agent config changed; run setup again.");
    atomicWrite(target.path, next);
    return outcome(command, existing);
  }

  const key = serversKey(target.format);
  const entry = command ? jsonEntry(target, command) : undefined;
  const snippet = entry ? JSON.stringify({ [key]: { [ENTRY]: entry } }, null, 2) : "";
  let data: unknown;
  try { data = text.trim() ? parseJsonc(text) : {}; }
  catch { throw new ManualEditError(target, "its JSON could not be parsed", snippet); }
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new ManualEditError(target, "it is not a JSON object", snippet);
  const object = data as Record<string, unknown>;
  const servers = (typeof object[key] === "object" && object[key] !== null ? object[key] : {}) as Record<string, unknown>;
  const existing = servers[ENTRY];
  if (entry ? JSON.stringify(existing) === JSON.stringify(entry) : existing === undefined || !isProxyEntry(existing))
    return "unchanged";
  try { JSON.parse(text || "{}"); }
  catch { throw new ManualEditError(target, "it contains comments", snippet); }
  if (entry) servers[ENTRY] = entry;
  else delete servers[ENTRY];
  object[key] = servers;
  const indent = text.match(/\n([ \t]+)"/)?.[1] ?? "  ";
  if ((fileText(target.path) ?? "") !== text) throw new Error("The agent config changed; run setup again.");
  atomicWrite(target.path, `${JSON.stringify(object, null, indent)}\n`);
  return outcome(entry, existing);
}
