import { lstatSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import { ManualEditError, proxyCommand, readEntry, targets, withoutTomlTable, writeEntry } from "../src/agents.js";
import { ApiError } from "../src/api.js";
import { browserCommand, gatewayUrl, login, logout, setup, signInUrl } from "../src/commands.js";
import { audit } from "../src/index.js";
import { checklist } from "../src/prompt.js";
import { gatewayFor } from "../src/servers.js";
import { loadState, saveState, statePath } from "../src/state.js";
import { CLOUD, fakeApi, gate, LOCAL, makeContext, proxyHarness, put, read, runCli, useTestHome } from "./helpers.js";

const { homeDir, opts, target } = useTestHome("toolstile-connect-");
const cmd = (client: Parameters<typeof proxyCommand>[0]) => proxyCommand(client, "0.2.0", "linux");
const saved = (server = CLOUD) => loadState(opts()).servers[server];

describe("agent config entries", () => {
  it.each(["claude-code", "cursor", "vscode", "devin", "kiro", "opencode", "codex", "grok"] as const)(
    "adds, keeps and removes entry for %s", (client) => {
      const t = target(client);
      expect(writeEntry(t, cmd(client))).toBe("added");
      expect(writeEntry(t, cmd(client))).toBe("unchanged");
      expect(readEntry(t)).toBeDefined();
      expect(writeEntry(t, null)).toBe("removed");
      expect(readEntry(t)).toBeUndefined();
    },
  );

  it("preserves existing keys, comments, permissions, symlinks, platform paths and refuses unsafe edits", () => {
    const home = homeDir();
    // Permissions & symlink preservation
    const vscode = target("vscode");
    put(vscode.path, "{}", 0o640);
    writeEntry(vscode, cmd("vscode"));
    expect(statSync(vscode.path).mode & 0o777).toBe(0o640);

    const cursor = target("cursor");
    const real = join(home, "dotfiles", "mcp.json");
    put(real, "{}");
    mkdirSync(dirname(cursor.path), { recursive: true });
    symlinkSync(real, cursor.path);
    writeEntry(cursor, cmd("cursor"));
    expect(lstatSync(cursor.path).isSymbolicLink()).toBe(true);
    expect(JSON.parse(read(real)).mcpServers.toolstile.command).toBe("npx");

    // Commented JSON & hand-written entries
    const gemini = target("gemini");
    put(gemini.path, '{\n  // keep\n  "theme": "dark"\n}\n');
    expect(() => writeEntry(gemini, cmd("gemini"))).toThrow(ManualEditError);
    expect(writeEntry(gemini, null)).toBe("unchanged");
    put(real, JSON.stringify({ mcpServers: { toolstile: { url: "https://mcp.toolstile.com/mcp" } } }));
    expect(writeEntry(cursor, null)).toBe("unchanged");
    expect(writeEntry(cursor, cmd("cursor"))).toBe("replaced");

    // Codex TOML inline refusal & Antigravity detection separation from Gemini
    put(target("codex").path, '[mcp_servers]\ntoolstile = { url = "https://mcp.toolstile.com/mcp" }\n');
    expect(() => writeEntry(target("codex"), cmd("codex"))).toThrow(ManualEditError);
    mkdirSync(join(home, ".gemini"), { recursive: true });
    expect(target("antigravity").detected).toBe(false);
    mkdirSync(join(home, ".gemini", "antigravity-cli"));
    expect(target("antigravity").detected).toBe(true);

    // Windows cmd wrapper, APPDATA Devin & XDG opencode.jsonc
    expect(proxyCommand("cursor", "0.2.0", "win32")).toEqual({ command: "cmd", args: ["/c", "npx", "-y", "toolstile@0.2.0", "mcp", "proxy", "--agent", "cursor"] });
    const appdata = join(home, "Roaming");
    expect(targets({ home, platform: "win32", env: { APPDATA: appdata } }).find((t) => t.client === "devin")!.path).toBe(join(appdata, "devin", "mcp_config.json"));
    put(join(home, "xdg", "opencode", "opencode.jsonc"), "{ // c\n}");
    expect(targets({ home, platform: "linux", env: { XDG_CONFIG_HOME: join(home, "xdg") } }).find((t) => t.client === "opencode")!.path).toContain("opencode.jsonc");

    // Proxy entries across clients are not flagged as duplicates
    for (const c of ["claude-code", "cursor", "grok", "opencode"] as const) writeEntry(target(c), cmd(c));
    expect(audit({ home, cwd: null, platform: "linux", env: {} }).findings).toEqual([]);
  });

  it("edits TOML tables cleanly with withoutTomlTable", () => {
    const cfg = '# head\n[mcp_servers.github]\ncommand = "gh"\n\n[mcp_servers.toolstile]\ncommand = "npx"\n\n[ "mcp_servers" . "toolstile" . tools ]\nx = 1\n\n[mcp_servers.toolstile-other]\ncommand = "keep"\n';
    const dropped = withoutTomlTable(cfg);
    expect(dropped).toContain("[mcp_servers.toolstile-other]");
    expect(dropped).not.toContain('command = "npx"');
    const replaced = withoutTomlTable(cfg, "toolstile", '[mcp_servers.toolstile]\ncommand = "new"\n');
    expect(replaced.indexOf('command = "new"')).toBeLessThan(replaced.indexOf("[mcp_servers.toolstile-other]"));
    expect(withoutTomlTable('model = "o3"\n', "toolstile", '[mcp_servers.toolstile]\ncommand = "new"\n')).toContain("\n\n[mcp_servers.toolstile]");
  });
});

describe("credentials, server-supplied URLs and checklist", () => {
  it("keeps credentials owner-only and migrates legacy bare-domain links", () => {
    const state = loadState(opts());
    state.agents.cursor = { id: "a", workspaceId: "w", server: CLOUD, label: "Cursor", token: "ts_x" };
    saveState(state, opts());
    expect(statSync(statePath(opts())).mode & 0o777).toBe(0o600);
    expect(statSync(join(homeDir(), "cfg")).mode & 0o777).toBe(0o700);
    expect(loadState(opts()).agents.cursor?.token).toBe("ts_x");

    put(statePath(opts()), {
      server: "https://toolstile.com",
      session: { token: "s", email: "me@test.invalid", expiresAt: "2030-01-01T00:00:00.000Z", server: "https://toolstile.com" },
      agents: { cursor: { id: "a", workspaceId: "w", server: "https://toolstile.com", label: "Cursor", token: "ts_x" } },
    });
    const upgraded = loadState(opts());
    expect(upgraded.current).toBe(CLOUD);
    expect(upgraded.agents.cursor).toMatchObject({ server: CLOUD, endpoint: "https://mcp.toolstile.com/mcp" });
  });

  it("validates signInUrl, gatewayUrl, browserCommand and rejects unsafe server links", async () => {
    expect(signInUrl(`${CLOUD}/device?user_code=AB`, CLOUD)?.href).toBe(`${CLOUD}/device?user_code=AB`);
    expect(signInUrl("http://localhost:4311/device", "http://localhost:4311")?.href).toBe("http://localhost:4311/device");
    for (const hostile of ["file:///etc/passwd", "javascript:alert(1)", "http://app.toolstile.com/device", "https://evil.test/device", "https://user:pass@app.toolstile.com/device", "https://app.toolstile.com:8443/device", ""])
      expect(signInUrl(hostile, CLOUD), hostile).toBeUndefined();
    expect(gatewayUrl("https://mcp.toolstile.com/mcp")).toBe("https://mcp.toolstile.com/mcp");
    for (const bad of ["http://mcp.toolstile.com/mcp", "https://user:pass@mcp.toolstile.com/mcp", "https://mcp.toolstile.com/mcp?q=1", "ws://localhost/mcp"])
      expect(gatewayUrl(bad), bad).toBeUndefined();

    // Only Toolstile Cloud may hand out a gateway on another origin, and only an HTTPS host under toolstile.com
    expect(gatewayFor(CLOUD, "https://mcp.toolstile.com/mcp")).toBe("https://mcp.toolstile.com/mcp");
    expect(gatewayFor(CLOUD, "https://toolstile.com/mcp")).toBe("https://toolstile.com/mcp");
    for (const hostile of ["https://evil.test/mcp", "https://toolstile.com.evil.test/mcp", "https://eviltoolstile.com/mcp", "https://mcp.toolstile.com:8443/mcp", "http://127.0.0.1:4310/mcp", "http://localhost/mcp", "http://mcp.toolstile.com/mcp", undefined, 42])
      expect(gatewayFor(CLOUD, hostile), String(hostile)).toBe(`${CLOUD}/mcp`);
    const selfHosted = "https://toolstile.example.com";
    expect(gatewayFor(selfHosted, `${selfHosted}/gateway/mcp`)).toBe(`${selfHosted}/gateway/mcp`);
    for (const hostile of ["https://mcp.toolstile.com/mcp", "https://other.example.com/mcp", "http://127.0.0.1:4310/mcp", "http://toolstile.example.com/mcp"])
      expect(gatewayFor(selfHosted, hostile), hostile).toBe(`${selfHosted}/mcp`);
    expect(gatewayFor(LOCAL, `${LOCAL}/other/mcp`)).toBe(`${LOCAL}/other/mcp`);
    expect(gatewayFor(LOCAL, "http://127.0.0.1:9999/mcp")).toBe(`${LOCAL}/mcp`);
    expect(gatewayFor(LOCAL, "https://mcp.toolstile.com/mcp")).toBe(`${LOCAL}/mcp`);

    const url = signInUrl(`${CLOUD}/device?a=1&calc.exe|whoami`, CLOUD)!.href;
    expect(browserCommand("win32", url)).toEqual(["rundll32", ["url.dll,FileProtocolHandler", url]]);
    expect(browserCommand("darwin", url)).toEqual(["open", [url]]);
    expect(browserCommand("linux", url)).toEqual(["xdg-open", [url]]);

    // Hostile link rejected completely
    const bad = fakeApi({ deviceCode: async () => ({ device_code: "dc", user_code: "ABCDEFGH", verification_uri: "https://evil.test/d", verification_uri_complete: "https://evil.test/d?x=1", expires_in: 600, interval: 5 }) });
    const { ctx: c1, output: o1 } = makeContext(homeDir(), bad.api);
    const opened: string[] = [];
    c1.openBrowser = (u) => opened.push(u);
    await expect(login(c1, { browser: true })).rejects.toThrow(/different address/);
    expect(o1()).not.toContain("evil");
    expect(opened).toEqual([]);

    // Fallback to safe verification_uri when only complete link is unsafe
    const fb = fakeApi({ deviceCode: async () => ({ device_code: "dc", user_code: "ABCDEFGH", verification_uri: `${CLOUD}/device`, verification_uri_complete: "file:///calc.exe", expires_in: 600, interval: 5 }) });
    const { ctx: c2, output: o2 } = makeContext(homeDir(), fb.api);
    c2.openBrowser = (u) => opened.push(u);
    expect(await login(c2, { browser: true })).toBe(0);
    expect(opened).toEqual([]);
    expect(o2()).toContain("ABCD-EFGH");
  });

  it("keeps checklist lines within terminal width", async () => {
    const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode() {} });
    const output = Object.assign(new PassThrough(), { columns: 40 });
    let text = "";
    output.on("data", (c: Buffer) => (text += c.toString()));
    const done = checklist("Which agents on this machine should use Toolstile?", [{ label: "Claude Desktop", hint: "~/Library/Application Support/Claude/claude_desktop_config.json", checked: false }], input, output);
    input.write(" \r");
    expect(await done).toEqual([true]);
    const visible = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
    expect(Math.max(...visible.map((l) => l.length))).toBeLessThan(40);
  });
});

describe("auth, setup and stdio proxy", () => {
  it("polls device flow with backoff, enables/disables agents, handles expired sessions, flags and denied sign-in", async () => {
    mkdirSync(join(homeDir(), ".cursor"));
    mkdirSync(join(homeDir(), ".codex"));
    const answers = ["authorization_pending", "slow_down"];
    const { api, calls, agents } = fakeApi({
      deviceToken: async () => {
        const code = answers.shift();
        if (code) throw new ApiError(400, code, code);
        return { access_token: "session", expires_in: 1 };
      },
    });
    const { ctx, output } = makeContext(homeDir(), api);
    const opened: string[] = [];
    ctx.openBrowser = (u) => opened.push(u);

    expect(await setup(ctx, { enable: "cursor,codex", deviceName: "box" })).toBe(0);
    expect(opened).toEqual([`${CLOUD}/device?user_code=ABCDEFGH&device_name=box&next=setup`]);
    expect(output()).toContain("Restart Cursor and Codex to pick up the change.");
    expect(calls).toEqual(["device:box", "add:Cursor", "add:Codex"]);

    // Re-creates agent deleted from dashboard
    agents.delete("a1");
    expect(await setup(ctx, { enable: "cursor" })).toBe(0);
    expect(loadState(opts()).agents.cursor?.id).toBe("a3");

    // Disable & expired session triggers fresh sign-in
    expect(await setup(ctx, { disable: "cursor" })).toBe(0);
    expect(readEntry(target("cursor"))).toBeUndefined();
    const origAccount = api.account;
    api.account = async (t) => (t === "session" ? Promise.reject(new ApiError(401, "Unauthorized")) : origAccount(t));
    api.deviceToken = async () => ({ access_token: "fresh", expires_in: 1 });
    expect(await setup(ctx, { enable: "cursor", browser: false })).toBe(0);
    expect(saved()?.session?.token).toBe("fresh");

    // Validates flags before signing in & stops on access_denied
    await expect(setup(ctx, { enable: "nope" })).rejects.toThrow(/unknown agent/);
    const denied = fakeApi({ deviceToken: async () => { throw new ApiError(400, "denied", "access_denied"); } });
    await expect(setup(makeContext(homeDir(), denied.api, { TOOLSTILE_CONFIG_DIR: join(homeDir(), "cfg-denied") }).ctx, { enable: "cursor" })).rejects.toThrow("Sign-in was denied");

    // CLI flag parsing for mcp setup
    const cliRun = (...args: string[]) => runCli(homeDir(), ["mcp", "setup", ...args], { TOOLSTILE_CONFIG_DIR: join(homeDir(), "cfg-cli") });
    expect(cliRun("--enable=cursor", "--server=http://127.0.0.1:9", "--no-browser").stderr).toContain("Could not reach http://127.0.0.1:9");
    expect(cliRun("--server").stderr).toContain("--server needs a value");
    expect(cliRun("--server", "http://example.com").stderr).toContain("--server must use https://");
  });

  it("relays JSON/SSE, recovers 404 sessions and answers dropped or revoked requests", async () => {
    async function run(responses: (() => Response)[], lines: string[]) {
      const reqs: RequestInit[] = [];
      const p = proxyHarness(async (_u, init) => {
        if (init?.method === "GET") return new Response(null, { status: 405 });
        reqs.push(init ?? {});
        return responses.shift()?.() ?? new Response(null, { status: 405 });
      });
      p.input.end(lines.join("\n") + "\n");
      await p.done;
      return { written: p.messages(), reqs };
    }
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const ok = await run([
      () => Response.json({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } }, { headers: { "Mcp-Session-Id": "s1" } }),
      () => new Response('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n', { headers: { "Content-Type": "text/event-stream" } }),
    ], [init, list]);
    expect(ok.written).toHaveLength(2);
    expect((ok.reqs[1]!.headers as Record<string, string>)["Mcp-Session-Id"]).toBe("s1");
    expect(ok.reqs.at(-1)!.method).toBe("DELETE");

    const rec = await run([
      () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s1" } }),
      () => new Response("gone", { status: 404 }),
      () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "Mcp-Session-Id": "s2" } }),
      () => new Response(null, { status: 202 }),
      () => Response.json({ jsonrpc: "2.0", id: 2, result: { tools: [] } }),
    ], [init, list]);
    expect(rec.written).toHaveLength(2);
    expect((rec.reqs[4]!.headers as Record<string, string>)["Mcp-Session-Id"]).toBe("s2");

    const err = await run([() => new Response("revoked", { status: 401 })], [list]);
    expect(err.written[0]).toMatchObject({ id: 2, error: { code: -32000, message: expect.stringMatching(/toolstile mcp setup/) } });
  });
});

describe("credential conflicts and revocation order", () => {
  it("publishes disable before cleanup and does not recreate disabled config", async () => {
    const { api, agents } = fakeApi();
    const { ctx } = makeContext(homeDir(), api);
    await login(ctx, { browser: false });
    await setup(ctx, { enable: "cursor" });
    const oldId = loadState(opts()).agents.cursor!.id;

    const g = gate();
    const origRemove = api.removeAgent;
    api.removeAgent = async (...args) => { if (args[2] === oldId) await g.pause(); return origRemove(...args); };
    const disabling = setup(ctx, { disable: "cursor" });
    await g.reached;
    expect(loadState(opts()).agents.cursor).toBeUndefined();
    expect(await setup(ctx, { enable: "cursor,codex" })).toBe(0);
    // The first command goes on to revoke what it turned off, and leaves the other command's agents alone
    g.release();
    expect(await disabling).toBe(0);
    expect(agents.has(oldId)).toBe(false);
    expect(readEntry(target("codex"))).toBeTruthy();
    expect(readEntry(target("cursor"))).toBeTruthy();

    // Failed remote disable stays locally removed
    api.removeAgent = async () => { throw new ApiError(503, "down"); };
    await expect(setup(ctx, { disable: "cursor" })).rejects.toThrow("Disabled locally, but remote cleanup failed");
    expect(loadState(opts()).agents.cursor).toBeUndefined();
    expect(readEntry(target("cursor"))).toBeUndefined();
  });

  it("cleans up losing setup authorization, preserves older auth on conflict and reports cleanup errors", async () => {
    const { api, calls, agents } = fakeApi();
    const { ctx } = makeContext(homeDir(), api);
    await login(ctx, { browser: false });
    const g = gate();
    const origAdd = api.addAgent;
    let n = 0;
    api.addAgent = async (...args) => {
      const created = await origAdd(...args);
      if (++n === 1) await g.pause();
      return created;
    };
    const losing = setup(ctx, { enable: "cursor" });
    const rejected = expect(losing).rejects.toThrow("changed in another command");
    await g.reached;
    expect(await setup(ctx, { enable: "cursor" })).toBe(0);
    g.release(); await rejected;
    expect([...agents.keys()]).toEqual(["a2"]);
    expect(calls).toContain("remove:a1");

    // 503 during cleanup reports cleanup failure; 404 accepts already removed
    for (const status of [404, 503]) {
      const cfg = { TOOLSTILE_CONFIG_DIR: join(homeDir(), `cfg-${status}`) };
      const { api: a2 } = fakeApi();
      const { ctx: c2 } = makeContext(homeDir(), a2, cfg);
      await login(c2, { browser: false });
      const add2 = a2.addAgent;
      a2.addAgent = async (...args) => {
        const created = await add2(...args);
        const w = loadState({ home: homeDir(), env: cfg }); w.servers[CLOUD]!.device!.label = "w"; saveState(w, { home: homeDir(), env: cfg });
        return created;
      };
      a2.removeAgent = async () => { throw new ApiError(status, "fail"); };
      await expect(setup(c2, { enable: "cursor" })).rejects.toThrow(status === 404 ? "changed in another command" : "Agent cleanup failed");
    }
  });

  it("orders login/logout revocation after local save and cleans up failed logins", async () => {
    const { api } = fakeApi();
    const { ctx } = makeContext(homeDir(), api);
    await login(ctx, { browser: false });
    api.deviceToken = async () => ({ access_token: "replacement", expires_in: 1 });
    const revoked: string[] = [];
    api.signOut = async (t) => { expect(saved()?.session?.token).toBe("replacement"); revoked.push(t); };
    await login(ctx, { browser: false });
    expect(revoked).toEqual(["session"]);

    api.signOut = async (t) => { expect(saved()?.session).toBeUndefined(); revoked.push(t); throw new ApiError(503, "offline"); };
    expect(await logout(ctx)).toBe(0);
    expect(revoked).toEqual(["session", "replacement"]);

    // Account lookup failure revokes newly issued session
    const rev2: string[] = [];
    const { api: failing } = fakeApi({ account: async () => { throw new Error("boom"); }, signOut: async (t) => { rev2.push(t); } });
    await expect(login(makeContext(homeDir(), failing).ctx, { browser: false })).rejects.toThrow("boom");
    expect(rev2).toEqual(["session"]);
  });
});
