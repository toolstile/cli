export type Severity = "high" | "medium" | "low" | "info";

export type ClientId =
  | "claude-code" | "claude-desktop" | "cursor" | "codex" | "vscode" | "windsurf"
  | "devin" | "gemini" | "cline" | "grok" | "opencode" | "kiro" | "antigravity";

export interface Location { file: string; pointer: string; }

export interface ConfigFile {
  client: ClientId;
  path: string;
  data: unknown;
  mode?: number;
  exposure?: "group" | "others" | null;
}

export interface ServerEntry {
  client: ClientId;
  file: string;
  pointer: string;
  path: string[];
  name: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  envKey: string;
  argsKey: "args" | "command";
  url?: string;
  headers: Record<string, string>;
  headerKeys: Record<string, string>;
  extraSecrets: Record<string, string>;
  autoApproved: string[];
}

export interface ApprovalSetting { client: ClientId; location: Location; subject: string; }

export interface Finding {
  rule: string;
  severity: Severity;
  title: string;
  subject: string;
  note: string;
  detail: string;
  fix: string;
  locations: Location[];
  weight: number;
}

export interface AuditResult {
  files: { client: ClientId; path: string }[];
  unreadable: { client: ClientId; path: string; error: string }[];
  servers: number;
  clients: ClientId[];
  findings: Finding[];
  score: number | null;
  grade: string | null;
}
