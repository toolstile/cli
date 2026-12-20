import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { renderCard, shareText } from "../src/card.js";
import { score, shellPath } from "../src/checks.js";
import { audit } from "../src/index.js";
import { redact, renderJson, renderReport, style } from "../src/report.js";
import { classify } from "../src/secrets.js";
import { exposureOf } from "../src/sources.js";
import { API_KEY, GITHUB_TOKEN, OPENAI_KEY, put, read, runCli, useTempDir } from "./helpers.js";

const homeDir = useTempDir("toolstile-home-");
let home: string, project: string;
beforeEach(() => { home = homeDir(); project = join(home, "project"); mkdirSync(project); });
const run = () => audit({ home, cwd: project, platform: "darwin", env: {} });

describe("audit", () => {
  it("handles empty and clean setups", () => {
    expect(run()).toMatchObject({ files: [], grade: null });
    put(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_TOKEN}" } },
        gh: { command: "npx", args: ["-y", "gh-mcp@1.0.0"], env: { GITHUB_TOKEN: "${GITHUB_TOKEN}", NOTES_DIR: "/Users/me/notes" } },
      },
    }, 0o600);
    expect(run()).toMatchObject({ findings: [], grade: "A", score: 100 });
  });

  it("flags plaintext secrets, copied secrets, duplicates and never prints secret values", () => {
    put(join(home, ".claude.json"), {
      mcpServers: {
        search: { type: "http", url: "https://search.example.com/mcp", headers: { Authorization: API_KEY } },
        toolstile: { type: "http", url: "https://toolstile.com/mcp" },
      },
    }, 0o600);
    put(join(home, ".codex", "config.toml"),
      `[mcp_servers.search]\nurl = "https://search.example.com/mcp"\n[mcp_servers.search.http_headers]\nAuthorization = "${API_KEY}"\n`, 0o600);
    put(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        github: { command: "npx", args: ["-y", "pkg@1.0.0", "--token", GITHUB_TOKEN], env: { GITHUB_PERSONAL_ACCESS_TOKEN: GITHUB_TOKEN } },
        toolstile: { url: "https://toolstile.com/mcp" },
      },
    }, 0o600);
    const r = run();
    expect(r.findings.filter((f) => f.rule === "plaintext-secret")).toHaveLength(3);
    expect(r.findings.find((f) => f.rule === "copied-secret")?.title).toBe("Same authorization header copied into 2 files");
    expect(r.findings.filter((f) => f.rule === "duplicated-server").map((f) => f.title)).toEqual(["search is set up separately in 2 clients"]);
    for (const out of [renderReport(r, home, style(false)), renderJson(r), renderCard(r), shareText(r)]) {
      expect(out).not.toContain(GITHUB_TOKEN);
      expect(out).not.toContain(GITHUB_TOKEN.slice(4, 16));
    }
    expect(renderCard(r) + shareText(r)).not.toContain("github");
  });

  it("reads multi-client user and project formats including OpenCode, Grok, Kiro, Antigravity, Devin, VS Code and Claude", () => {
    put(join(home, ".config", "opencode", "opencode.json"), {
      mcp: { gh: { type: "local", command: ["npx", "-y", "gh-mcp"], environment: { GITHUB_TOKEN } }, timeout: { fetch: 5000 }, servers: { docs: { type: "remote", url: "http://docs.example.com/mcp" } } },
    }, 0o600);
    put(join(home, ".grok", "config.toml"), `[mcp_servers.gh]\ncommand = "gh-mcp"\nenv = { GITHUB_TOKEN = "${GITHUB_TOKEN}" }\n`, 0o600);
    put(join(project, ".kiro", "settings", "mcp.json"), { mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN } } } }, 0o600);
    put(join(home, ".gemini", "config", "mcp_config.json"), { mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN } } } }, 0o600);
    put(join(project, ".agents", "mcp_config.json"), { mcpServers: { t: { serverUrl: "https://t.example.com/mcp", headers: { Authorization: API_KEY } } } }, 0o600);
    put(join(home, ".config", "devin", "mcp_config.json"), { mcpServers: { remote: { url: "http://mcp.example.com/mcp" } } }, 0o600);
    put(join(project, ".devin", "mcp_config.local.json"), { mcpServers: { mine: { command: "node", args: ["s.js"], env: { GITHUB_TOKEN } } } }, 0o600);
    put(join(home, "Library", "Application Support", "Code", "User", "settings.json"),
      `{\n  // comment\n  "mcp": { "servers": { /* remote */ "docs": { "type": "http", "url": "https://docs.example.com/mcp?api_key=abcd1234efgh5678", }, } },\n}`, 0o600);
    put(join(home, ".claude.json"), { projects: { "/Users/me/app": { mcpServers: { db: { command: "uvx", args: ["mcp-server-postgres"] } } } } }, 0o600);
    put(join(project, ".mcp.json"), { mcpServers: { sentry: { command: "npx", args: ["-y", "@sentry/mcp-server@0.9.0"] } } }, 0o600);

    const r = run();
    expect(r.clients.sort()).toEqual(["antigravity", "claude-code", "devin", "grok", "kiro", "opencode", "vscode"]);
    expect(r.servers).toBe(11);
    const loc = (rule: string, client: string) => r.findings.find((f) => f.rule === rule && f.subject.includes(client))?.locations[0]?.pointer;
    expect(loc("plaintext-secret", "OpenCode")).toBe("mcp.gh.environment.GITHUB_TOKEN");
    expect(loc("unpinned-package", "OpenCode")).toBe("mcp.gh.command[2]");
    expect(loc("unpinned-package", "Claude Code")).toBe('projects["/Users/me/app"].mcpServers.db.args[0]');

    const appdata = join(home, "Roaming");
    put(join(appdata, "devin", "mcp_config.json"), { mcpServers: { remote: { url: "http://mcp.example.com/mcp" } } }, 0o600);
    expect(audit({ home, cwd: null, platform: "win32", env: { APPDATA: appdata } }).findings.map((f) => f.title)).toContain("Unencrypted remote server: remote (Devin Desktop)");
  });

  it("flags unpinned packages, cmd/wsl wrappers, insecure http, broad filesystem and auto-approvals", () => {
    put(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        a: { command: "npx", args: ["-y", "@scope/server"] },
        b: { command: "npx", args: ["-y", "server@latest"] },
        c: { command: "npx", args: ["-y", "server@^1.2.0"] },
        d: { command: "npx", args: ["-y", "@scope/pinned@1.2.3"] },
        e: { command: "docker", args: ["run", "-i", "--rm", "--privileged", "ghcr.io/org/server"] },
        f: { command: "cmd", args: ["/c", "npx", "-y", "other-server"] },
        g: { command: "wsl", args: ["-d", "Ubuntu", "uvx", "mcp-server-git"] },
        h: { command: "cmd /c npx -y @scope/server@1.0.0" },
        remote: { serverUrl: "http://mcp.example.com/sse" },
        local: { serverUrl: "http://localhost:3000/mcp" },
      },
    }, 0o600);
    put(join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"), {
      mcpServers: {
        fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@2025.7.1", home] },
        root: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@2025.7.1", "/"] },
        scoped: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@2025.7.1", join(home, "code")] },
      },
    }, 0o600);
    put(join(home, ".claude", "settings.json"), {
      permissions: { allow: ["mcp__github", "mcp__linear__get_issue", "Bash(git status)", "mcp__sentry__*"] },
      enableAllProjectMcpServers: true,
    }, 0o600);

    const r = run();
    expect(r.findings.filter((f) => f.rule === "unpinned-package").map((f) => f.subject)).toEqual([
      "a (Cursor)", "b (Cursor)", "c (Cursor)", "e (Cursor)", "f (Cursor)", "g (Cursor)",
    ]);
    expect(r.findings.filter((f) => f.rule === "privileged-container")).toHaveLength(1);
    expect(r.findings.filter((f) => f.rule === "insecure-transport").map((f) => f.subject)).toEqual(["remote (Cursor)"]);
    expect(r.findings.filter((f) => f.rule === "broad-filesystem").map((f) => f.subject)).toEqual(["fs (Claude Desktop)", "root (Claude Desktop)"]);
    expect(r.findings.filter((f) => f.rule === "auto-approved-tools")).toHaveLength(3);
  });

  it("handles parse errors, BOM, unreadable files and never leaks file text", () => {
    put(join(home, ".codex", "config.toml"), `[mcp_servers.x]\nAPI_KEY = "${OPENAI_KEY}\ncommand = "npx"\n`, 0o600);
    put(join(home, ".cursor", "mcp.json"), `{\n  // comment\n  "mcpServers": { "x": { "env": { "TOKEN": "${OPENAI_KEY}" } oops } }\n}`, 0o600);
    put(join(home, ".grok", "config.toml"), '\uFEFF[mcp_servers.fetch]\ncommand = "uvx"\nargs = ["mcp-server-fetch==2025.1.17"]\n', 0o600);
    put(join(home, ".codeium"), "not a folder", 0o600);
    const r = run();
    expect(r.servers).toBe(1);
    const errors = Object.fromEntries(r.unreadable.map((u) => [u.path, u.error]));
    expect(errors[join(home, ".codex", "config.toml")]).toMatch(/^invalid TOML at line 2, column \d+$/);
    expect(errors[join(home, ".cursor", "mcp.json")]).toBe("invalid JSON at line 3, column 89");
    for (const out of [renderJson(r), renderJson(redact(r, home, project)), renderReport(r, home, style(false))]) {
      expect(out).not.toContain(OPENAI_KEY.slice(0, 12));
      expect(out).not.toContain("API_KEY");
      expect(out).not.toContain("oops");
    }
    put(join(home, ".cursor", "mcp.json"), `{\n  "mcpServers": {`, 0o600);
    expect(run().unreadable.find((u) => u.client === "cursor")?.error).toBe("invalid JSON at line 2, column 18");
    if (process.getuid?.() !== 0) {
      put(join(home, ".cursor", "mcp.json"), { mcpServers: { x: { env: { TOKEN: OPENAI_KEY } } } }, 0o000);
      expect(run().unreadable.find((u) => u.client === "cursor")?.error).toBe("permission denied");
    }
  });

  it("checks exposure, secret keys, scoring, redaction and shell paths", () => {
    expect(exposureOf(0o644, [0o755, 0o755])).toBe("others");
    expect(exposureOf(0o644, [0o750, 0o755])).toBe("group");
    expect(exposureOf(0o644, [0o700, 0o750, 0o755])).toBeNull();
    expect(exposureOf(0o600, [0o755])).toBeNull();
    expect(exposureOf(0o640, [0o701])).toBeNull();

    const v = "q8W7e6R5t4Y3u2I1o0P9";
    for (const k of ["OPENAI_KEY", "stripe-key", "KEY"]) expect(classify(k, v), k).toBe("credential");
    for (const k of ["PUBLIC_KEY", "KEY_ID", "KEY_FILE", "MONKEY"]) expect(classify(k, v), k).toBeNull();

    const f = (weight: number) => ({ rule: "x", severity: "high" as const, title: "", subject: "", note: "", detail: "", fix: "", locations: [], weight });
    expect(score([])).toEqual({ score: 100, grade: "A" });
    expect(score([f(10)])).toEqual({ score: 83, grade: "B" });
    expect(score([f(200)]).score).toBe(20);

    expect(shellPath("/Users/me/.claude.json", "/Users/me")).toBe("~/.claude.json");
    expect(shellPath("/Users/me/Library/Application Support/x.json", "/Users/me")).toBe("~/'Library/Application Support/x.json'");
    expect(shellPath("/etc/it's.json", "/Users/me")).toBe("'/etc/it'\\''s.json'");

    put(join(home, ".claude.json"), { projects: { [join(home, "Work", "acme")]: { mcpServers: { render: { type: "http", url: "https://mcp.render.com/mcp", headers: { Authorization: API_KEY } } } } } }, 0o600);
    put(join(project, ".mcp.json"), { mcpServers: { db: { command: "npx", args: ["-y", "db-mcp"] } } }, 0o600);
    const out = renderJson(redact(run(), home, project)) + renderReport(redact(run(), home, project), home, style(false), true);
    expect(out).not.toContain(home);
    expect(out).not.toContain("acme");
    expect(out).toContain('projects[\\"…\\"].mcpServers.render');
    expect(out).toContain("<project>/.mcp.json");
  });
});

describe("cli", () => {
  it("supports --json, --fail-on, --card, --redact and rejects unknown options", () => {
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"], env: { TOKEN: GITHUB_TOKEN } } } }, 0o600);
    const ok = runCli(home, ["audit", "--json", "--no-project"]);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).findings).toHaveLength(2);
    expect(ok.stdout).not.toContain(GITHUB_TOKEN);

    const failed = runCli(home, ["--no-project", "--fail-on", "high"]);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("Plaintext secrets (1)");

    const card = join(home, "card.svg");
    expect(runCli(home, ["--no-project", "--card", card]).status).toBe(0);
    expect(read(card)).toContain("npx toolstile audit");

    put(join(home, ".codex", "config.toml"), `[mcp_servers.x]\nAPI_KEY = "${OPENAI_KEY}\n`, 0o600);
    const broken = runCli(home, ["audit", "--json", "--no-project", "--redact"]);
    expect(broken.status).toBe(0);
    expect(broken.stdout).not.toContain(OPENAI_KEY.slice(0, 12));
    expect(runCli(home, ["--nope"]).status).toBe(2);
  });

  it("handles inline empty values, boolean=value flags and auto-approved JSON fix text", () => {
    put(join(home, ".claude", "settings.json"), { permissions: { allow: ["mcp__github__*"] } }, 0o600);

    const projectEmpty = runCli(home, ["audit", "--json", "--project="]);
    expect(projectEmpty.status).toBe(0);
    expect(projectEmpty.stderr).not.toContain("needs a value");

    const jsonBoolVal = runCli(home, ["audit", "--json=1", "--no-project"]);
    expect(jsonBoolVal.status).toBe(0);
    const parsed = JSON.parse(jsonBoolVal.stdout) as { findings: { rule: string; fix: string }[] };
    expect(parsed.findings).toContainEqual(
      expect.objectContaining({
        rule: "auto-approved-tools",
        fix: "Allow specific read-only tools (mcp__server__tool) instead of whole servers.",
      }),
    );

    const failOnEmpty = runCli(home, ["audit", "--no-project", "--fail-on="]);
    expect(failOnEmpty.status).toBe(2);
    expect(failOnEmpty.stderr).toContain("--fail-on must be high, medium or low");
    expect(failOnEmpty.stderr).not.toContain("needs a value");
  });
});
