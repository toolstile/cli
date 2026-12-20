import { UserError } from "./servers.js";
import type { ClientId } from "./types.js";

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

export function parseClients(list: string | undefined, flag: string): ClientId[] {
  if (!list) return [];
  const ids = Object.keys(CLIENT_NAMES) as ClientId[];
  return list.split(",").map((raw) => {
    const value = raw.trim().toLowerCase();
    const match = ids.find((id) => id === value || CLIENT_NAMES[id].toLowerCase().replace(/\s+/g, "-") === value);
    if (!match) throw new UserError(`${flag}: unknown agent "${raw.trim()}". Use ${ids.join(", ")}.`);
    return match;
  });
}
