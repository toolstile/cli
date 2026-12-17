import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import { applyFixes, planFixes, runFix } from "../src/fix.js";
import { audit } from "../src/index.js";
import { style } from "../src/report.js";
import { BEARER, GITHUB_TOKEN, put, read, useTempDir } from "./helpers.js";

const homeDir = useTempDir("toolstile-fix-");
const versions: Record<string, string> = { "https://registry.npmjs.org/gh-mcp/latest": "1.4.2" };
const fakeFetch = (async (url: string) =>
  versions[url] ? new Response(JSON.stringify({ version: versions[url] })) : new Response("", { status: 404 })) as typeof fetch;

const opts = (home: string, env: Record<string, string> = {}) => ({
  home, cwd: null, platform: "darwin" as const, env: { SHELL: "/bin/zsh", ...env }, fetch: fakeFetch,
});

describe("audit --fix", () => {
  it("moves secrets in each client's syntax, pins packages, backs up files and updates shell profile", async () => {
    const home = homeDir();
    put(join(home, ".claude.json"), { numStartups: 3, mcpServers: { gh: { type: "stdio", command: "npx", args: ["-y", "gh-mcp@1.0.0"], env: { GITHUB_TOKEN } } } }, 0o600);
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN } } } }, 0o600);
    const vscode = join(home, "Library", "Application Support", "Code", "User", "mcp.json");
    put(vscode, `{\n  // mine\n  "servers": {\n    "t": { "type": "http", "url": "https://t.example.com/mcp", "headers": { "Authorization": "Bearer ${BEARER}" } },\n  },\n}\n`, 0o600);
    put(join(home, ".codex", "config.toml"), `model = "gpt-5"  # keep\n\n[mcp_servers.t]\nurl = "https://t.example.com/mcp"\nhttp_headers = { Authorization = "Bearer ${BEARER}" }\n\n[mcp_servers.gh]\ncommand = "npx"\nargs = ["-y", "gh-mcp@1.0.0"]\n\n[mcp_servers.gh.env]\nGITHUB_TOKEN = "${GITHUB_TOKEN}"\n\n[profiles.x]\nmodel = "o3"\n`, 0o600);
    const grok = join(home, ".grok", "config.toml");
    put(grok, `[mcp_servers.gh]\ncommand = "npx"\nargs = ["-y", "gh-mcp"]\n\n[mcp_servers.gh.env]\nGITHUB_TOKEN = "${GITHUB_TOKEN}"\n`, 0o600);
    const opencode = join(home, ".config", "opencode", "opencode.json");
    put(opencode, { mcp: { gh: { type: "local", command: ["npx", "-y", "gh-mcp"], environment: { GITHUB_TOKEN } } } }, 0o600);
    const antigravity = join(home, ".gemini", "config", "mcp_config.json");
    put(antigravity, { mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN } } } }, 0o600);
    put(join(home, ".zshrc"), "export FOO=1\n", 0o644);

    const plan = await planFixes(opts(home));
    expect(plan.manual.map((m) => m.reason)).toContain("Antigravity documents no environment variable references in its config");
    expect(JSON.stringify(plan.fixes.map((f) => f.changes))).not.toContain(GITHUB_TOKEN);
    expect(JSON.stringify(plan.fixes.map((f) => f.changes))).not.toContain(BEARER);

    const result = applyFixes(plan, plan.fixes, { home });
    expect(result.failed).toEqual([]);
    expect(JSON.parse(read(join(home, ".claude.json"))).mcpServers.gh.env.GITHUB_TOKEN).toBe("${GITHUB_TOKEN}");
    expect(JSON.parse(read(join(home, ".cursor", "mcp.json"))).mcpServers.gh).toMatchObject({ args: ["-y", "gh-mcp@1.4.2"], env: { GITHUB_TOKEN: "${env:GITHUB_TOKEN}" } });
    expect(read(vscode)).toBe(`{\n  // mine\n  "servers": {\n    "t": { "type": "http", "url": "https://t.example.com/mcp", "headers": { "Authorization": "Bearer \${env:T_TOKEN}" } },\n  },\n}\n`);
    expect(read(join(home, ".codex", "config.toml"))).toContain('bearer_token_env_var = "T_TOKEN"');
    expect(read(join(home, ".codex", "config.toml"))).toContain('env_vars = [ "GITHUB_TOKEN" ]');
    expect(read(grok)).toContain('args = [ "-y", "gh-mcp@1.4.2" ]');
    expect(JSON.parse(read(opencode)).mcp.gh).toEqual({ type: "local", command: ["npx", "-y", "gh-mcp@1.4.2"], environment: { GITHUB_TOKEN: "{env:GITHUB_TOKEN}" } });
    expect(JSON.parse(read(antigravity)).mcpServers.gh.env.GITHUB_TOKEN).toBe(GITHUB_TOKEN);

    const secretsFile = join(home, ".config", "toolstile", "secrets.env");
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
    expect(read(secretsFile)).toContain(`export GITHUB_TOKEN='${GITHUB_TOKEN}'\n`);
    expect(read(join(home, ".zshrc"))).toContain("toolstile audit --fix");
    expect(statSync(join(home, ".zshrc")).mode & 0o777).toBe(0o644);
    expect(readdirSync(result.backups!).length).toBeGreaterThanOrEqual(6);
    expect(audit(opts(home)).findings.filter((f) => f.rule === "plaintext-secret")).toHaveLength(1); // antigravity only
    expect((await planFixes(opts(home))).fixes).toEqual([]);
  });

  it("handles env name collisions, already-exported secrets, fish backslashes, unsupported clients and unpinnable packages", async () => {
    const home = homeDir();
    put(join(home, ".cursor", "mcp.json"), {
      mcpServers: {
        gh: { command: "npx", args: ["-y", "gone-mcp@latest"], env: { GITHUB_TOKEN } },
        dk: { command: "docker", args: ["run", "-i", "acme/mcp"] },
      },
    }, 0o600);
    put(join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"), {
      mcpServers: { gh: { command: "node", args: ["s.js", `--token=${GITHUB_TOKEN}`], env: { GITHUB_TOKEN } } },
    }, 0o600);
    put(join(home, ".codex", "config.toml"), `[mcp_servers.a]\ncommand = "node"\nenv = { github_token = "${GITHUB_TOKEN}", "api-key" = "${BEARER}" }\n`, 0o600);

    const collided = await planFixes(opts(home, { GITHUB_TOKEN: "ghp_someoneelse" }));
    expect(collided.fixes.map((f) => f.label)).toEqual(["gh (Cursor): move secret to $GH_GITHUB_TOKEN", "a (Codex): move secret to $github_token"]);
    expect(collided.manual.map((m) => m.reason)).toEqual(expect.arrayContaining([
      "Claude Desktop does not read environment variables in its config",
      "api-key is not a name a shell variable can have",
      "could not look up the current version of gone-mcp",
      "pin an image digest or an exact tag by hand",
    ]));

    const exported = await planFixes(opts(home, { GITHUB_TOKEN }));
    expect(exported.fixes.find((f) => f.label.includes("Cursor"))?.secrets).toEqual([]);
    expect((await planFixes({ ...opts(home), platform: "win32" })).profile).toBeNull();

    put(join(home, ".cursor", "mcp.json"), { mcpServers: { gh: { command: "node", args: ["s.js"], env: { API_KEY: "abc\\def123456" } } } }, 0o600);
    expect((await planFixes(opts(home, { SHELL: "/usr/local/bin/fish" }))).manual.map((m) => m.reason)).toContain("it contains a backslash, which fish would read differently");
  });

  it("offers approval removal unselected, restricts readable files and guards against concurrent or mismatched edits", async () => {
    const home = homeDir();
    put(join(home, ".claude", "settings.json"), { permissions: { allow: ["Bash(ls:*)", "mcp__github"] }, enableAllProjectMcpServers: true }, 0o600);
    const approvalPlan = await planFixes(opts(home));
    expect(approvalPlan.fixes.every((f) => !f.checked)).toBe(true);
    applyFixes(approvalPlan, approvalPlan.fixes, { home });
    expect(JSON.parse(read(join(home, ".claude", "settings.json")))).toEqual({ permissions: { allow: ["Bash(ls:*)"] } });

    // Inline TOML cannot be rewritten as its own table
    const inlineToml = `[mcp_servers]\nt = { url = "https://t.example.com/mcp", bearer_token = "${BEARER}" }\n`;
    put(join(home, ".codex", "config.toml"), inlineToml, 0o600);
    const badPlan = await planFixes(opts(home));
    expect(applyFixes(badPlan, badPlan.fixes, { home }).failed[0]?.reason).toBe("the edited file did not match the planned change");
    expect(read(join(home, ".codex", "config.toml"))).toBe(inlineToml);

    // File modified after planning is skipped
    const cursor = join(home, ".cursor", "mcp.json");
    put(cursor, { mcpServers: { gh: { command: "node", args: ["s.js"], env: { GITHUB_TOKEN } } } }, 0o600);
    const stalePlan = await planFixes(opts(home));
    put(cursor, { mcpServers: { gh: { command: "node", args: ["s.js"], env: { GITHUB_TOKEN: GITHUB_TOKEN.replace("a1", "z9") } } } }, 0o600);
    expect(applyFixes(stalePlan, stalePlan.fixes.filter((f) => f.file === cursor), { home }).failed[0]?.reason).toBe("the file changed after the changes were listed; run --fix again");

    if (process.platform !== "win32") {
      const pub = mkdtempSync("/tmp/toolstile-fix-");
      try {
        put(join(pub, ".cursor", "mcp.json"), { mcpServers: { gh: { command: "node", args: ["s.js"], env: { GITHUB_TOKEN } } } }, 0o644);
        chmodSync(pub, 0o755); chmodSync(join(pub, ".cursor"), 0o755);
        const p = await planFixes(opts(pub));
        const chmod = p.fixes.find((f) => f.rule === "readable-config")!;
        applyFixes(p, [chmod], { home: pub });
        expect(statSync(join(pub, ".cursor", "mcp.json")).mode & 0o777).toBe(0o600);
      } finally { rmSync(pub, { recursive: true, force: true }); }
    }
  });

  it("runFix previews without values and only applies with --yes", async () => {
    const home = homeDir();
    const cursor = join(home, ".cursor", "mcp.json");
    put(cursor, { mcpServers: { gh: { command: "node", args: ["s.js"], env: { GITHUB_TOKEN } } } }, 0o600);
    const before = read(cursor);
    const stdout = new PassThrough();
    let text = "";
    stdout.on("data", (c) => (text += c));

    expect(await runFix({ ...opts(home), stdin: new PassThrough(), stdout, style: style(false), yes: false, dryRun: false })).toBe(0);
    expect(text).toContain("Nothing changed.");
    expect(text).not.toContain(GITHUB_TOKEN);
    expect(read(cursor)).toBe(before);

    text = "";
    expect(await runFix({ ...opts(home), stdin: new PassThrough(), stdout, style: style(false), yes: true, dryRun: false })).toBe(0);
    expect(text).toMatch(/Grade B 83 → Grade A 100\/100/);
    expect(text).not.toContain(GITHUB_TOKEN);
  });
});
