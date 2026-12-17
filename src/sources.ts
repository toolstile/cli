import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ConfigParseError, parseConfig } from "./parse.js";
import type { ApprovalSetting, ClientId, ConfigFile, ServerEntry } from "./types.js";

export interface ScanOptions {
  home: string;
  cwd: string | null;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
}

type Kind = "mcp" | "claude-json" | "claude-settings" | "toml" | "opencode" | "vscode-settings" | "vscode-mcp";
export type TargetFormat = "mcpServers" | "vscode" | "toml" | "opencode";

export interface UserTarget {
  client: ClientId;
  path: string;
  format: TargetFormat;
  folders: string[];
  kind: Kind;
}

export const CLIENT_NAMES: Record<ClientId, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  cursor: "Cursor",
  codex: "Codex",
  vscode: "VS Code",
  windsurf: "Windsurf",
  devin: "Devin Desktop",
  gemini: "Gemini CLI",
  cline: "Cline",
  grok: "Grok Build",
  opencode: "OpenCode",
  kiro: "Kiro",
  antigravity: "Antigravity",
};

export function appData({ home, platform, env }: Omit<ScanOptions, "cwd">): string {
  if (platform === "darwin") return join(home, "Library", "Application Support");
  if (platform === "win32") return env.APPDATA ?? join(home, "AppData", "Roaming");
  return env.XDG_CONFIG_HOME ?? join(home, ".config");
}

export const devinDir = (opts: Omit<ScanOptions, "cwd">) =>
  opts.platform === "win32" ? join(appData(opts), "devin") : join(opts.home, ".config", "devin");

export const opencodeDir = ({ home, env }: Omit<ScanOptions, "cwd">) =>
  join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "opencode");

const CLINE_SETTINGS = ["globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"];

/** Canonical user-level config target for each supported client (shared by audit and mcp setup). */
export function userTargets(opts: Omit<ScanOptions, "cwd">): UserTarget[] {
  const { home, env } = opts;
  const data = appData(opts);
  const codex = env.CODEX_HOME ?? join(home, ".codex");
  const code = ["Code", "Code - Insiders"].map((e) => join(data, e, "User")).find(existsSync) ?? join(data, "Code", "User");
  const cline = join(code, "globalStorage", "saoudrizwan.claude-dev");
  const opencode = opencodeDir(opts);
  const opencodeFile = ["opencode.json", "opencode.jsonc"].map((n) => join(opencode, n)).find(existsSync) ?? join(opencode, "opencode.json");
  const gemini = join(home, ".gemini");
  const devin = devinDir(opts);
  const rows: [ClientId, string, TargetFormat, string | string[], Kind][] = [
    ["claude-code", join(home, ".claude.json"), "mcpServers", join(home, ".claude"), "claude-json"],
    ["claude-desktop", join(data, "Claude", "claude_desktop_config.json"), "mcpServers", join(data, "Claude"), "mcp"],
    ["cursor", join(home, ".cursor", "mcp.json"), "mcpServers", join(home, ".cursor"), "mcp"],
    ["codex", join(codex, "config.toml"), "toml", codex, "toml"],
    ["vscode", join(code, "mcp.json"), "vscode", code, "vscode-mcp"],
    ["windsurf", join(home, ".codeium", "windsurf", "mcp_config.json"), "mcpServers", join(home, ".codeium", "windsurf"), "mcp"],
    ["devin", join(devin, "mcp_config.json"), "mcpServers", devin, "mcp"],
    ["gemini", join(gemini, "settings.json"), "mcpServers", gemini, "mcp"],
    ["cline", join(cline, "settings", "cline_mcp_settings.json"), "mcpServers", cline, "mcp"],
    ["grok", join(home, ".grok", "config.toml"), "toml", join(home, ".grok"), "toml"],
    ["opencode", opencodeFile, "opencode", opencode, "opencode"],
    ["kiro", join(home, ".kiro", "settings", "mcp.json"), "mcpServers", join(home, ".kiro"), "mcp"],
    ["antigravity", join(gemini, "config", "mcp_config.json"), "mcpServers", [join(gemini, "antigravity"), join(gemini, "antigravity-cli")], "mcp"],
  ];
  return rows.map(([client, path, format, folders, kind]) => ({ client, path, format, folders: [folders].flat(), kind }));
}

function candidates(opts: ScanOptions): { client: ClientId; path: string; kind: Kind }[] {
  const { home, cwd } = opts;
  const data = appData(opts);
  const opencode = opencodeDir(opts);
  const list: { client: ClientId; path: string; kind: Kind }[] = [
    ...userTargets(opts).map(({ client, path, kind }) => ({ client, path, kind })),
    { client: "claude-code", path: join(home, ".claude", "settings.json"), kind: "claude-settings" },
    { client: "opencode", path: join(opencode, "opencode.json"), kind: "opencode" },
    { client: "opencode", path: join(opencode, "opencode.jsonc"), kind: "opencode" },
    { client: "antigravity", path: join(home, ".gemini", "antigravity", "mcp_config.json"), kind: "mcp" },
  ];
  for (const edition of ["Code", "Code - Insiders"]) {
    list.push(
      { client: "vscode", path: join(data, edition, "User", "settings.json"), kind: "vscode-settings" },
      { client: "vscode", path: join(data, edition, "User", "mcp.json"), kind: "vscode-mcp" },
      { client: "cline", path: join(data, edition, "User", ...CLINE_SETTINGS), kind: "mcp" },
    );
  }
  list.push({ client: "cline", path: join(data, "Cursor", "User", ...CLINE_SETTINGS), kind: "mcp" });

  if (cwd) {
    const dir = resolve(cwd);
    const project: [ClientId, string[], Kind][] = [
      ["claude-code", [".mcp.json"], "mcp"],
      ["claude-code", [".claude", "settings.json"], "claude-settings"],
      ["claude-code", [".claude", "settings.local.json"], "claude-settings"],
      ["cursor", [".cursor", "mcp.json"], "mcp"],
      ["vscode", [".vscode", "mcp.json"], "vscode-mcp"],
      ["gemini", [".gemini", "settings.json"], "mcp"],
      ["codex", [".codex", "config.toml"], "toml"],
      ["devin", [".devin", "mcp_config.json"], "mcp"],
      ["devin", [".devin", "mcp_config.local.json"], "mcp"],
      ["grok", [".grok", "config.toml"], "toml"],
      ["opencode", ["opencode.json"], "opencode"],
      ["opencode", ["opencode.jsonc"], "opencode"],
      ["opencode", [".opencode", "opencode.json"], "opencode"],
      ["opencode", [".opencode", "opencode.jsonc"], "opencode"],
      ["kiro", [".kiro", "settings", "mcp.json"], "mcp"],
      ["antigravity", [".agents", "mcp_config.json"], "mcp"],
    ];
    for (const [client, parts, kind] of project) list.push({ client, path: join(dir, ...parts), kind });
  }

  const seen = new Set<string>();
  return list.filter((c) => (seen.has(c.path) ? false : (seen.add(c.path), true)));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
function stringRecord(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isObject(v)) for (const [k, x] of Object.entries(v)) if (typeof x === "string") out[k] = x;
  return out;
}

export function pointerJoin(base: string, key: string): string {
  const part = /^[A-Za-z_$][\w$-]*$/.test(key) ? key : /^\d+$/.test(key) ? `[${key}]` : `[${JSON.stringify(key)}]`;
  return !base ? part : part.startsWith("[") ? `${base}${part}` : `${base}.${part}`;
}

export const argKeys = (s: ServerEntry, index: number): string[] =>
  s.argsKey === "command" ? ["command", String(index + 1)] : ["args", String(index)];

function toServer(client: ClientId, file: string, path: string[], name: string, v: unknown): ServerEntry | null {
  if (!isObject(v)) return null;
  const list = Array.isArray(v.command) ? strings(v.command) : null;
  const envKey = client === "opencode" ? "environment" : "env";
  const bearer = str(v.bearer_token);
  const headerKeys: Record<string, string> = {};
  for (const key of ["headers", "http_headers"]) for (const k of Object.keys(stringRecord(v[key]))) headerKeys[k] = key;
  return {
    client,
    file,
    pointer: path.reduce(pointerJoin, ""),
    path,
    name,
    command: list ? list[0] : str(v.command),
    args: list ? list.slice(1) : strings(v.args),
    env: stringRecord(v[envKey]),
    envKey,
    argsKey: list ? "command" : "args",
    url: str(v.url) ?? str(v.serverUrl) ?? str(v.httpUrl),
    headers: { ...stringRecord(v.headers), ...stringRecord(v.http_headers) },
    headerKeys,
    extraSecrets: bearer ? { bearer_token: bearer } : {},
    autoApproved: [...strings(v.alwaysAllow), ...strings(v.autoApprove)],
  };
}

function serversAt(client: ClientId, file: string, base: string[], v: unknown): ServerEntry[] {
  if (!isObject(v)) return [];
  return Object.entries(v).flatMap(([name, def]) => {
    const server = toServer(client, file, [...base, name], name, def);
    return server ? [server] : [];
  });
}

function opencodeServers(client: ClientId, file: string, mcp: unknown): ServerEntry[] {
  if (!isObject(mcp)) return [];
  const grouped = isObject(mcp.servers) && typeof mcp.servers.type !== "string";
  const direct = Object.fromEntries(
    Object.entries(mcp).filter(([name, def]) => !(grouped && name === "servers") && isObject(def) && typeof def.type === "string"),
  );
  return [...serversAt(client, file, ["mcp"], direct), ...(grouped ? serversAt(client, file, ["mcp", "servers"], mcp.servers) : [])];
}

function claudeApprovals(file: ConfigFile): ApprovalSetting[] {
  const data = file.data;
  if (!isObject(data)) return [];
  const out: ApprovalSetting[] = [];
  if (data.enableAllProjectMcpServers === true)
    out.push({ client: file.client, location: { file: file.path, pointer: "enableAllProjectMcpServers" }, subject: "every MCP server in project .mcp.json files" });
  const allow = isObject(data.permissions) ? strings(data.permissions.allow) : [];
  allow.forEach((rule, i) => {
    if (!rule.startsWith("mcp__")) return;
    const rest = rule.slice("mcp__".length);
    if (rest === "*" || !rest.includes("__") || rest.endsWith("__*"))
      out.push({ client: file.client, location: { file: file.path, pointer: `permissions.allow[${i}]` }, subject: rule });
  });
  return out;
}

export function exposureOf(fileMode: number, ancestorModes: number[]): "group" | "others" | null {
  if (fileMode & 0o004 && ancestorModes.every((m) => m & 0o001)) return "others";
  if (fileMode & 0o040 && ancestorModes.every((m) => m & 0o010)) return "group";
  return null;
}

function ancestorModes(path: string): number[] {
  const modes: number[] = [];
  for (let dir = dirname(path); ; ) {
    try { modes.push(statSync(dir).mode & 0o777); }
    catch { modes.push(0); }
    const parent = dirname(dir);
    if (parent === dir) return modes;
    dir = parent;
  }
}

export interface Discovery {
  files: ConfigFile[];
  unreadable: { client: ClientId; path: string; error: string }[];
  servers: ServerEntry[];
  approvals: ApprovalSetting[];
}

function readError(code: string | undefined): string {
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (code === "EISDIR") return "is a directory";
  return code && /^E[A-Z]+$/.test(code) ? `could not read it (${code})` : "could not read it";
}

export function discover(opts: ScanOptions): Discovery {
  const result: Discovery = { files: [], unreadable: [], servers: [], approvals: [] };
  for (const c of candidates(opts)) {
    let text: string;
    let mode: number | undefined;
    try {
      const stat = statSync(c.path);
      if (!stat.isFile()) continue;
      mode = opts.platform === "win32" ? undefined : stat.mode & 0o777;
      text = readFileSync(c.path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") result.unreadable.push({ client: c.client, path: c.path, error: readError(code) });
      continue;
    }
    let data: unknown;
    try { data = parseConfig(c.path, text); }
    catch (error) {
      result.unreadable.push({ client: c.client, path: c.path, error: error instanceof ConfigParseError ? error.message : "could not parse it" });
      continue;
    }
    const file: ConfigFile = { client: c.client, path: c.path, data, mode, exposure: mode === undefined ? undefined : exposureOf(mode, ancestorModes(c.path)) };
    result.files.push(file);
    if (!isObject(data)) continue;

    switch (c.kind) {
      case "mcp": result.servers.push(...serversAt(c.client, c.path, ["mcpServers"], data.mcpServers)); break;
      case "claude-json":
        result.servers.push(...serversAt(c.client, c.path, ["mcpServers"], data.mcpServers));
        if (isObject(data.projects))
          for (const [project, conf] of Object.entries(data.projects))
            if (isObject(conf)) result.servers.push(...serversAt(c.client, c.path, ["projects", project, "mcpServers"], conf.mcpServers));
        break;
      case "claude-settings": result.approvals.push(...claudeApprovals(file)); break;
      case "toml": result.servers.push(...serversAt(c.client, c.path, ["mcp_servers"], data.mcp_servers)); break;
      case "opencode": result.servers.push(...opencodeServers(c.client, c.path, data.mcp)); break;
      case "vscode-settings": if (isObject(data.mcp)) result.servers.push(...serversAt(c.client, c.path, ["mcp", "servers"], data.mcp.servers)); break;
      case "vscode-mcp": result.servers.push(...serversAt(c.client, c.path, ["servers"], data.servers)); break;
    }
  }
  return result;
}
