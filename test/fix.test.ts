import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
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
    expect(plan.manual.map((m) => m.reason)).toContain("Antigravity documents no environment variable references in its config. Start the server through a script that sets the secret, or use its OAuth sign-in");
    expect(JSON.stringify(plan.fixes.map((f) => f.changes))).not.toContain(GITHUB_TOKEN);
    expect(JSON.stringify(plan.fixes.map((f) => f.changes))).not.toContain(BEARER);

    const result = applyFixes(plan, plan.fixes, { home });
    expect(result.failed).toEqual([]);
    expect(JSON.parse(read(join(home, ".claude.json"))).mcpServers.gh.env.GITHUB_TOKEN).toBe("${TOOLSTILE_MCP_GH_GITHUB_TOKEN}");
    expect(JSON.parse(read(join(home, ".cursor", "mcp.json"))).mcpServers.gh).toMatchObject({ args: ["-y", "gh-mcp@1.4.2"], env: { GITHUB_TOKEN: "${env:TOOLSTILE_MCP_GH_GITHUB_TOKEN}" } });
    expect(read(vscode)).toBe(`{\n  // mine\n  "servers": {\n    "t": { "type": "http", "url": "https://t.example.com/mcp", "headers": { "Authorization": "Bearer \${env:TOOLSTILE_MCP_T_TOKEN}" } },\n  },\n}\n`);
    expect(read(join(home, ".codex", "config.toml"))).toContain('bearer_token_env_var = "TOOLSTILE_MCP_T_TOKEN"');
    expect(read(join(home, ".codex", "config.toml"))).toContain(`GITHUB_TOKEN = "${GITHUB_TOKEN}"`);
    expect(read(join(home, ".codex", "config.toml"))).not.toContain("env_vars");
    expect(read(grok)).toContain('args = [ "-y", "gh-mcp@1.4.2" ]');
    expect(JSON.parse(read(opencode)).mcp.gh).toEqual({ type: "local", command: ["npx", "-y", "gh-mcp@1.4.2"], environment: { GITHUB_TOKEN: "{env:TOOLSTILE_MCP_GH_GITHUB_TOKEN}" } });
    expect(JSON.parse(read(antigravity)).mcpServers.gh.env.GITHUB_TOKEN).toBe(GITHUB_TOKEN);

    const secretsFile = join(home, ".config", "toolstile", "secrets.env");
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
    expect(read(secretsFile).match(/^export .*/gm)).toEqual([
      `export TOOLSTILE_MCP_GH_GITHUB_TOKEN='${GITHUB_TOKEN}'`, `export TOOLSTILE_MCP_T_TOKEN='${BEARER}'`,
    ]);
    expect(read(join(home, ".zshrc"))).toContain("toolstile audit --fix");
    expect(statSync(join(home, ".zshrc")).mode & 0o777).toBe(0o644);
    expect(readdirSync(result.backups!).length).toBeGreaterThanOrEqual(6);
    expect(audit(opts(home)).findings.filter((f) => f.rule === "plaintext-secret")).toHaveLength(2); // Codex env and Antigravity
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

    const collided = await planFixes(opts(home, { TOOLSTILE_MCP_GH_GITHUB_TOKEN: "ghp_someoneelse" }));
    expect(collided.fixes.map((f) => f.label)).toEqual(["gh (Cursor): move secret to $TOOLSTILE_MCP_GH_GITHUB_TOKEN_2"]);
    expect(collided.manual.map((m) => m.reason)).toEqual(expect.arrayContaining([
      "Claude Desktop does not read environment variables in its config. Start the server through a script that sets the secret, or use its OAuth sign-in",
      "Codex passes a variable on only under its own name, and other tools may read github_token. Start the server through a script that sets github_token from TOOLSTILE_MCP_A_GITHUB_TOKEN, and list that name in env_vars",
      "could not look up the current version of gone-mcp",
      "pin an image digest or an exact tag by hand",
    ]));

    const exported = await planFixes(opts(home, { GITHUB_TOKEN }));
    expect(exported.fixes[0]?.secrets).toEqual([{ name: "TOOLSTILE_MCP_GH_GITHUB_TOKEN", value: GITHUB_TOKEN }]);
    expect((await planFixes({ ...opts(home), platform: "win32" })).profile).toBeNull();

    put(join(home, ".cursor", "mcp.json"), { mcpServers: { gh: { command: "node", args: ["s.js"], env: { API_KEY: "abc\\def123456" } } } }, 0o600);
    expect((await planFixes(opts(home, { SHELL: "/usr/local/bin/fish" }))).manual.map((m) => m.reason)).toContain("it contains a backslash, which fish would read differently");
  });

  it("gives each secret its own name and leaves the server's own key as it was", async () => {
    const home = homeDir();
    const claude = join(home, ".claude.json");
    const url = "postgres://app:it's-pr0d-pw@db.example.com/app";
    put(claude, {
      mcpServers: {
        pg: { command: "pg-mcp", env: { DATABASE_URL: url, API_URL: "https://h.example.com/mcp?apiKey=abcd1234efgh" } },
        "a-b": { command: "x", env: { C_TOKEN: "first-value-1" } },
        a: { command: "x", env: { B_C_TOKEN: "second-value-2" } },
        partial: { command: "x", env: { MY_TOKEN: `\${OTHER:-${GITHUB_TOKEN}}` } },
        arg: { command: "x", args: ["--token", "argument-value-3"] },
      },
    }, 0o600);
    const plan = await planFixes(opts(home));
    expect(plan.manual.map((m) => `${m.subject}: ${m.reason}`)).toEqual([
      "partial (Claude Code) mcpServers.partial.env.MY_TOKEN: it sits next to or inside a variable reference. Take it out of the config and set the variable instead",
      "arg (Claude Code) mcpServers.arg.args[1]: it is part of a command, an argument or a URL. Pass it in env or a header if the server allows that, or use its OAuth sign-in",
    ]);
    applyFixes(plan, plan.fixes, { home });

    const { mcpServers } = JSON.parse(read(claude));
    expect(mcpServers.pg.env).toEqual({ DATABASE_URL: "${TOOLSTILE_MCP_PG_DATABASE_URL}", API_URL: "${TOOLSTILE_MCP_PG_API_URL}" });
    expect(mcpServers["a-b"].env).toEqual({ C_TOKEN: "${TOOLSTILE_MCP_A_B_C_TOKEN}" });
    expect(mcpServers.a.env).toEqual({ B_C_TOKEN: "${TOOLSTILE_MCP_A_B_C_TOKEN_2}" });
    expect(mcpServers.partial.env.MY_TOKEN).toContain(GITHUB_TOKEN);

    const secretsFile = join(home, ".config", "toolstile", "secrets.env");
    const loaded = spawnSync("/bin/sh", ["-c", `. "$1"; env`, "sh", secretsFile], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout;
    expect(loaded.split("\n").filter((l) => /TOKEN|URL/.test(l)).sort()).toEqual([
      "TOOLSTILE_MCP_A_B_C_TOKEN=first-value-1", "TOOLSTILE_MCP_A_B_C_TOKEN_2=second-value-2",
      "TOOLSTILE_MCP_PG_API_URL=https://h.example.com/mcp?apiKey=abcd1234efgh", `TOOLSTILE_MCP_PG_DATABASE_URL=${url}`,
    ]);
  });

  it("keeps a setup from an earlier --fix working and names the exports it left", async () => {
    const home = homeDir();
    const secretsFile = join(home, ".config", "toolstile", "secrets.env");
    const zshrc = `[ -f ~/.config/toolstile/secrets.env ] && . ~/.config/toolstile/secrets.env  # MCP server secrets, added by toolstile audit --fix\n`;
    const saved = `# saved\nexport GITHUB_TOKEN='${GITHUB_TOKEN}'\nexport T_TOKEN='${BEARER}'\nexport DATABASE_URL="postgres://a:pw12345678@h/db"\nexport UNUSED_KEY='zzz-unused-1'\n`;
    const codex = `[mcp_servers.t]\nurl = "https://t.example.com/mcp"\nbearer_token_env_var = "T_TOKEN"\n\n[mcp_servers.pg]\ncommand = "pg-mcp"\nenv_vars = ["DATABASE_URL"]\n`;
    const cursor = { mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN: "${env:GITHUB_TOKEN}" } } } };
    put(secretsFile, saved, 0o600);
    put(join(home, ".zshrc"), zshrc);
    put(join(home, ".codex", "config.toml"), codex, 0o600);
    put(join(home, ".cursor", "mcp.json"), cursor, 0o600);
    const fix = async () => {
      const stdout = Object.assign(new PassThrough(), { columns: 1000 });
      let text = "";
      stdout.on("data", (c) => (text += c));
      expect(await runFix({ ...opts(home), stdin: new PassThrough(), stdout, style: style(false), yes: true, dryRun: false })).toBe(0);
      for (const secret of [GITHUB_TOKEN, BEARER, "pw12345678", "zzz-unused-1"]) expect(text).not.toContain(secret);
      return text.replace(/\s+/g, " ");
    };

    const first = await fix();
    expect(first).toContain("Older names in ~/.config/toolstile/secrets.env (4)");
    expect(first).toContain("• GITHUB_TOKEN: rename it to TOOLSTILE_MCP_GH_GITHUB_TOKEN in that file and in gh (Cursor).");
    expect(first).toContain("• T_TOKEN: rename it to TOOLSTILE_MCP_T_TOKEN in that file and in t (Codex).");
    expect(first).toContain("• DATABASE_URL: pg (Codex) needs this exact name.");
    expect(first).toContain("from TOOLSTILE_MCP_PG_DATABASE_URL");
    expect(first).toContain("• UNUSED_KEY: no config checked here refers to it.");
    expect(first).toContain("Nothing to fix.");
    expect(read(secretsFile)).toBe(saved);
    expect(read(join(home, ".zshrc"))).toBe(zshrc);
    expect(read(join(home, ".codex", "config.toml"))).toBe(codex);
    expect(JSON.parse(read(join(home, ".cursor", "mcp.json")))).toEqual(cursor);

    // The same secret pasted into another client gets a prefixed name; the old one stays for the configs that use it.
    put(join(home, ".claude.json"), { mcpServers: { gh: { command: "gh-mcp", env: { GITHUB_TOKEN } } } }, 0o600);
    await fix();
    const after = `${saved}export TOOLSTILE_MCP_GH_GITHUB_TOKEN='${GITHUB_TOKEN}'\n`;
    expect(read(secretsFile)).toBe(after);
    expect(JSON.parse(read(join(home, ".claude.json"))).mcpServers.gh.env.GITHUB_TOKEN).toBe("${TOOLSTILE_MCP_GH_GITHUB_TOKEN}");
    expect(JSON.parse(read(join(home, ".cursor", "mcp.json")))).toEqual(cursor);
    expect(await fix()).toContain("Nothing to fix.");
    expect(read(secretsFile)).toBe(after);
    expect(read(join(home, ".zshrc"))).toBe(zshrc);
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

  describe("files that are not valid UTF-8", () => {
    const latin1 = Buffer.from("# caf\xe9\n", "latin1");
    const reasons = (result: ReturnType<typeof applyFixes>) => result.failed.map((f) => f.reason);
    const secretsFile = (home: string) => join(home, ".config", "toolstile", "secrets.env");

    it.each<[string, string[], string, string]>([
      ["TOML", [".grok", "config.toml"], `[mcp_servers.gh]\ncommand = "x"\nenv = { GITHUB_TOKEN = "${GITHUB_TOKEN}" }\n`, "# caf\xe9\n"],
      ["JSON", [".cursor", "mcp.json"], JSON.stringify({ mcpServers: { gh: { command: "x", env: { GITHUB_TOKEN } } } }), "\n// caf\xe9\n"],
    ])("leaves a %s config as it is and saves none of its secrets", async (_name, path, text, comment) => {
      const home = homeDir();
      const file = join(home, ...path);
      put(file, text, 0o600);
      appendFileSync(file, Buffer.from(comment, "latin1"));
      const before = readFileSync(file);
      const plan = await planFixes(opts(home));
      const result = applyFixes(plan, plan.fixes, { home });
      expect(reasons(result)).toEqual(["the file is not valid UTF-8"]);
      expect(result.applied).toEqual([]);
      expect(readFileSync(file)).toEqual(before);
      expect(existsSync(join(home, ".config", "toolstile"))).toBe(false);
      expect(existsSync(join(home, ".zshrc"))).toBe(false);
    });

    it.each([[".zshrc"], [".config/toolstile/secrets.env"]])("moves no secret when ~/%s is one, and still pins packages", async (name) => {
      const home = homeDir();
      const cursor = join(home, ".cursor", "mcp.json");
      put(cursor, { mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN } } } }, 0o600);
      put(join(home, name), "", 0o600);
      appendFileSync(join(home, name), latin1);
      const plan = await planFixes(opts(home));
      const result = applyFixes(plan, plan.fixes, { home });
      expect(reasons(result)).toEqual([`~/${name} is not valid UTF-8`]);
      expect(JSON.parse(read(cursor)).mcpServers.gh).toEqual({ command: "npx", args: ["-y", "gh-mcp@1.4.2"], env: { GITHUB_TOKEN } });
      expect(readFileSync(join(home, name))).toEqual(latin1);
      expect(existsSync(name === ".zshrc" ? secretsFile(home) : join(home, ".zshrc"))).toBe(false);
    });

    it("moves secrets when the profile already loads them, since it is not edited", async () => {
      const home = homeDir();
      put(join(home, ".cursor", "mcp.json"), { mcpServers: { gh: { command: "x", env: { GITHUB_TOKEN } } } }, 0o600);
      put(join(home, ".zshrc"), ". ~/.config/toolstile/secrets.env\n");
      appendFileSync(join(home, ".zshrc"), latin1);
      const before = readFileSync(join(home, ".zshrc"));
      const plan = await planFixes(opts(home));
      expect(applyFixes(plan, plan.fixes, { home }).failed).toEqual([]);
      expect(read(secretsFile(home))).toContain(GITHUB_TOKEN);
      expect(readFileSync(join(home, ".zshrc"))).toEqual(before);
    });
  });

  it("lists what it cannot fix for every rule of the audit", async () => {
    const home = homeDir();
    const only = async (server: Record<string, unknown>) => {
      put(join(home, ".cursor", "mcp.json"), { mcpServers: { s: server } }, 0o600);
      const plan = await planFixes(opts(home));
      expect(plan.fixes).toEqual([]);
      return [audit(opts(home)).findings.map((f) => `${f.rule} ${f.severity}`), plan.manual.map((m) => `${m.severity} ${m.subject}: ${m.reason}`)];
    };
    const image = "ghcr.io/acme/mcp:1.0.0";
    expect(await only({ command: "docker", args: ["run", "--privileged", image] })).toEqual([
      ["privileged-container high"], ["high s (Cursor) runs with --privileged: remove it unless the server truly needs it"],
    ]);
    expect(await only({ command: "docker", args: ["run", "--network", "host", "-v", "/var/run/docker.sock:/s", image] })).toEqual([
      ["privileged-container high"], ["high s (Cursor) runs with --network=host, the Docker socket: remove them unless the server truly needs them"],
    ]);
    expect(await only({ command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@1.0.0", "/", "~"] })).toEqual([
      ["broad-filesystem medium"], ["medium s (Cursor) can read everything in /, ~: allow only the project folders the agent needs"],
    ]);
    expect(await only({ url: "http://mcp.example.com/mcp" })).toEqual([["insecure-transport high"], [expect.stringContaining("switch to https://")]]);
    expect(await only({ command: "docker", args: ["run", "acme/mcp"] })).toEqual([["unpinned-package medium"], [expect.stringContaining("pin an image digest")]]);
    expect(await only({ command: "x", alwaysAllow: ["a"] })).toEqual([["auto-approved-tools low"], [expect.stringContaining("keep only read-only tools")]]);
    expect(await only({ command: "x", args: ["--token", "argument-value-3"] })).toEqual([["plaintext-secret high"], [expect.stringContaining("Pass it in env")]]);
  });

  it("hides a secret that is also the server's name in the list of changes", async () => {
    const home = homeDir();
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { allletterpass: { command: "x", args: ["--token", "allletterpass"], env: { API_TOKEN: "allletterpass" } } } }, 0o600);
    const plan = await planFixes(opts(home));
    expect([plan.fixes.length, plan.manual.length]).toEqual([1, 1]);
    expect(JSON.stringify([plan.fixes.map((f) => [f.label, f.changes]), plan.manual, plan.fixes[0]!.secrets[0]!.name])).not.toMatch(/allletterpass/i);
  });

  it("hides a short secret inside a longer server name in the list of changes", async () => {
    const home = homeDir();
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { prod_s3cret: { command: "npx", args: ["-y", "gh-mcp"], env: { DB: "postgres://app:s3cret@h/db" } } } }, 0o600);
    const plan = await planFixes(opts(home));
    expect(plan.fixes).toHaveLength(2);
    expect(JSON.stringify([plan.fixes.map((f) => [f.label, f.changes, f.secrets.map((x) => x.name)]), plan.manual])).not.toMatch(/s3cret/i);
  });

  it("never looks up or prints a secret read as a package name", async () => {
    const home = homeDir();
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { x: { command: "npx", args: ["--token", "hunter-value-42", "x-mcp@1.0.0"] } } }, 0o600);
    const asked: string[] = [];
    const plan = await planFixes({ ...opts(home), fetch: (async (url: string) => { asked.push(url); return new Response("", { status: 404 }); }) as typeof fetch });
    expect(asked).toEqual([]);
    expect(JSON.stringify([plan.fixes, plan.manual])).not.toContain("hunter-value-42");
  });
});
