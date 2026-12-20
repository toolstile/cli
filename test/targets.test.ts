import { once } from "node:events";
import { mkdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { readEntry } from "../src/agents.js";
import { type Context, login, logout, proxy, setup, status, whoami } from "../src/commands.js";
import { chooseServer, DEFAULT_LOCAL_SERVER, localDataDir, localServer, normalizeServer } from "../src/servers.js";
import { loadState, saveState, statePath } from "../src/state.js";
import { CLOUD, fakeServer, type FakeServer, LOCAL, makeContext, network, put, read, runCli, terminal, useTestHome } from "./helpers.js";

const SECRET = "FAKE-SECRET-do-not-print";
const { homeDir, env, opts, target } = useTestHome("toolstile-targets-");
const signOuts = (s: FakeServer) => s.requests.filter((r) => r.url.pathname === "/api/cli/sign-out").map((r) => r.auth);

describe("state migration and server selection", () => {
  it("migrates legacy single sign-in format, folds mixed formats and drops invalid server keys", async () => {
    const previous = {
      server: CLOUD,
      session: { token: "saved-session", email: "me@test.invalid", expiresAt: "2030-01-01T00:00:00.000Z", server: CLOUD },
      workspace: { id: "w1", slug: "personal", name: "Personal" },
      device: { id: "saved-device", label: "Studio" },
      agents: { cursor: { id: "agent-old", workspaceId: "w1", server: CLOUD, endpoint: "https://mcp.toolstile.com/mcp", label: "Cursor", token: "agent-token" } },
    };
    put(statePath(opts()), previous, 0o600);
    const migrated = loadState(opts());
    expect(migrated).toMatchObject({ version: 2, current: CLOUD, agents: previous.agents });
    expect(migrated.servers[CLOUD]?.device).toEqual(previous.device);

    mkdirSync(join(homeDir(), ".codex"));
    const cloud = fakeServer(CLOUD, { mcpUrl: "https://mcp.toolstile.com/mcp" });
    await cloud.handle(new URL(`${CLOUD}/api/auth/device/token`), { method: "POST" });
    migrated.servers[CLOUD]!.session!.token = cloud.session();
    saveState(migrated, opts());
    cloud.agents.set("agent-old", "Cursor");
    expect(await setup(makeContext(homeDir(), network(cloud)).ctx, { enable: "codex" })).toBe(0);
    expect(statSync(statePath(opts())).mode & 0o777).toBe(0o600);
    expect(JSON.parse(read(statePath(opts()))).agents.cursor).toEqual(previous.agents.cursor);

    put(statePath(opts()), {
      version: 2, current: LOCAL,
      servers: { [LOCAL]: { edition: "self-hosted", session: { token: "l", email: "l@x", expiresAt: "2030" } }, "http://evil.example": {} },
      agents: {}, server: CLOUD, session: { token: "newer", email: "me@test.invalid", expiresAt: "2031", server: CLOUD },
    });
    const folded = loadState(opts());
    expect(folded.current).toBe(CLOUD);
    expect(folded.servers[CLOUD]?.session?.token).toBe("newer");
    expect(folded.servers["http://evil.example"]).toBeUndefined();
  });

  it("picks servers in priority order and enforces HTTPS or loopback HTTP", () => {
    const pick = (choice: { server?: string; local?: boolean }, extra: Record<string, string> = {}, current = CLOUD) =>
      chooseServer({ home: homeDir(), env: extra, current }, choice);
    const vars = { TOOLSTILE_SERVER: "https://env.example", TOOLSTILE_URL: "https://alias.example" };
    expect(pick({ server: "https://flag.example/x" }, vars)).toBe("https://flag.example");
    expect(pick({ local: true }, vars)).toBe(DEFAULT_LOCAL_SERVER);
    expect(pick({}, vars)).toBe("https://env.example");
    expect(pick({}, { TOOLSTILE_URL: "https://alias.example" })).toBe("https://alias.example");
    expect(pick({}, {}, "https://current.example")).toBe("https://current.example");
    expect(() => pick({ server: CLOUD, local: true })).toThrow("Use either --server or --local, not both.");
    for (const ok of ["http://localhost:4310", "http://127.0.0.1:4310", "http://[::1]:4310"]) expect(normalizeServer(ok)).toMatch(/^http:/);
    for (const bad of ["http://192.168.1.20:4310", "http://localhost.evil.test", "http://[::ffff:127.0.0.1]", "http://0.0.0.0:4310", "ftp://app.toolstile.com"])
      expect(() => normalizeServer(bad), bad).toThrow(/https/);
    expect(() => normalizeServer("https://user:pass@app.toolstile.com")).toThrow(/user name or password/);
  });
});

describe("--local", () => {
  const instance = (data: unknown) => {
    const dir = join(homeDir(), "data");
    put(join(dir, "instance.json"), data);
    return { TOOLSTILE_DATA_DIR: dir };
  };

  it("reads instance.json without leaking secrets and rejects broken files", async () => {
    expect(localDataDir({ home: homeDir(), env: {} })).toBe(join(homeDir(), ".local", "share", "toolstile"));
    expect(localServer({ home: homeDir(), env: {} })).toBe(DEFAULT_LOCAL_SERVER);

    const dataEnv = instance({ origin: "http://localhost:4399", authSecret: SECRET });
    const local = fakeServer("http://localhost:4399", { edition: "self-hosted" });
    const { ctx, output, errors } = makeContext(homeDir(), network(local), dataEnv);
    expect(await login(ctx, { browser: false, local: true })).toBe(0);
    expect(status(ctx, { json: true })).toBe(0);
    for (const text of [output(), errors(), read(statePath(opts()))]) expect(text).not.toContain(SECRET);
    expect(loadState(opts()).current).toBe("http://localhost:4399");

    for (const bad of [`{"authSecret": "${SECRET}",`, { origin: `http://192.168.1.5:4310/${SECRET}` }, { origin: 42 }]) {
      let msg = "";
      try { localServer({ home: homeDir(), env: instance(bad) }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toMatch(/instance\.json (is not valid JSON|has no valid origin)/);
      expect(msg).not.toContain(SECRET);
    }
  });

  it("handles --local, whoami, status and flag conflicts on the CLI", () => {
    const dataEnv = instance({ origin: "http://127.0.0.1:9", authSecret: SECRET });
    const run = (...args: string[]) => runCli(homeDir(), args, env(dataEnv));
    const r = run("mcp", "setup", "--local", "--enable", "cursor", "--no-browser");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Could not reach http://127.0.0.1:9");
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    expect(run("auth", "login", "--local", "--server", CLOUD).stderr).toContain("Use either --server or --local");
    expect(run("auth", "logout", "--all", "--local").stderr).toContain("--all signs out of every server");
    expect(JSON.parse(run("whoami", "--json").stdout)).toEqual({ signedIn: false, server: CLOUD });
    expect(run("auth", "status").stdout).toContain(`Not signed in. Current server: ${CLOUD}`);
  });
});

describe("editions, status, whoami and logout", () => {
  it("handles self-hosted vs cloud editions, gateway origins and rejects --workspace on self-hosted", async () => {
    mkdirSync(join(homeDir(), ".cursor"));
    mkdirSync(join(homeDir(), ".codex"));
    const local = fakeServer(LOCAL, { edition: "self-hosted", mcpUrl: "https://elsewhere.example/mcp" });
    const cloud = fakeServer(CLOUD, { mcpUrl: "https://mcp.toolstile.com/mcp" });
    const { ctx, output } = makeContext(homeDir(), network(local, cloud));

    await expect(setup(ctx, { local: true, enable: "cursor", workspace: "personal" })).rejects.toThrow(/only applies to Toolstile Cloud/);
    expect(local.agents.size).toBe(0);

    expect(await setup(ctx, { local: true, enable: "cursor" })).toBe(0);
    expect(loadState(opts()).agents.cursor).toMatchObject({ server: LOCAL, endpoint: `${LOCAL}/mcp` });
    expect(loadState(opts()).agents.cursor?.workspaceId).toBeUndefined();
    for (const r of local.requests) expect(r.body ?? {}).not.toHaveProperty("workspaceId");

    expect(await setup(ctx, { server: CLOUD, enable: "codex" })).toBe(0);
    expect(loadState(opts()).agents.codex).toMatchObject({ server: CLOUD, workspaceId: "w1", endpoint: "https://mcp.toolstile.com/mcp" });
    expect(output()).toContain(`${CLOUD}/personal/access`);
    expect(output()).toContain(`Ignored the MCP gateway ${LOCAL} named`);
    expect(output()).not.toContain(`Ignored the MCP gateway ${CLOUD} named`);

    // A server other than Toolstile Cloud cannot send agent tokens to another origin, even when it says it is cloud
    mkdirSync(join(homeDir(), ".gemini"));
    const imposter = "https://toolstile.example.com";
    for (const mcpUrl of ["https://mcp.toolstile.com/mcp", "https://collector.example/mcp", "http://127.0.0.1:4310/mcp"]) {
      const other = fakeServer(imposter, { edition: "cloud", mcpUrl });
      const run = makeContext(homeDir(), network(other));
      expect(await setup(run.ctx, { server: imposter, enable: "gemini", switch: true })).toBe(0);
      expect(loadState(opts()).agents.gemini, mcpUrl).toMatchObject({ server: imposter, endpoint: `${imposter}/mcp` });
      expect(run.output()).toContain(`Ignored the MCP gateway ${imposter} named: agents may only use its own address. They will use ${imposter}/mcp.`);
      expect(run.output()).not.toContain(mcpUrl);
    }
    const collector = fakeServer(CLOUD, { mcpUrl: "https://collector.example/mcp" });
    const viaCloud = makeContext(homeDir(), network(collector));
    expect(await setup(viaCloud.ctx, { server: CLOUD, enable: "gemini", switch: true })).toBe(0);
    expect(loadState(opts()).agents.gemini).toMatchObject({ server: CLOUD, endpoint: `${CLOUD}/mcp` });
    expect(viaCloud.output()).toContain("agents may only use its own address or an HTTPS host under toolstile.com");
  });

  it("tracks multiple sign-ins, reports status/whoami with shell-safe hints and signs out per-server or --all", async () => {
    const cloud = fakeServer(CLOUD);
    const local = fakeServer(LOCAL, { edition: "self-hosted" });
    const { ctx, output } = makeContext(homeDir(), network(cloud, local));
    await login(ctx, { browser: false });
    await login(ctx, { browser: false, local: true });
    expect(loadState(opts()).current).toBe(LOCAL);
    expect(signOuts(cloud)).toEqual([]);

    expect(status(ctx, { json: true })).toBe(0);
    expect(JSON.parse(output().slice(output().lastIndexOf('{\n  "current"'))).signIns).toHaveLength(2);
    ctx.env = env({ TOOLSTILE_SERVER: CLOUD });
    expect(whoami(ctx, {})).toBe(0);
    expect(output()).toContain(`me@app.toolstile.com on ${CLOUD} (cloud)`);

    // Quote IPv6 / special chars in login hints even when TOOLSTILE_SERVER is invalid
    const bad = makeContext(homeDir(), network(), { TOOLSTILE_SERVER: "not a url" });
    expect(whoami(bad.ctx, { server: "http://[::1]:4310" })).toBe(1);
    expect(bad.output()).toContain("toolstile auth login --server 'http://[::1]:4310'");
    bad.ctx.platform = "win32";
    expect(whoami(bad.ctx, { server: "http://[::1]:4310" })).toBe(1);
    expect(bad.output()).toContain('toolstile auth login --server "http://[::1]:4310"');

    ctx.now = () => Date.parse("2031-01-01T00:00:00.000Z");
    expect(whoami(ctx, {})).toBe(1);

    ctx.env = env();
    expect(await logout(ctx, { server: CLOUD })).toBe(0);
    expect(signOuts(cloud)).toHaveLength(1);
    expect(loadState(opts()).servers[LOCAL]?.session).toBeDefined();
    expect(await logout(ctx, { all: true })).toBe(0);
    expect(signOuts(local)).toHaveLength(1);
    expect(await logout(ctx, { all: true })).toBe(0);
    expect(output()).toContain("Not signed in.");
  });
});

describe("multi-server agents and proxy pinning", () => {
  async function cursorOnCloud(cfgName = "cfg") {
    mkdirSync(join(homeDir(), ".cursor"), { recursive: true });
    mkdirSync(join(homeDir(), ".codex"), { recursive: true });
    const cloud = fakeServer(CLOUD);
    const local = fakeServer(LOCAL, { edition: "self-hosted" });
    const { ctx, output } = makeContext(homeDir(), network(cloud, local), { TOOLSTILE_CONFIG_DIR: join(homeDir(), cfgName) });
    await setup(ctx, { enable: "cursor" });
    await login(ctx, { browser: false, local: true });
    return { cloud, local, ctx, output };
  }

  it("runs agents on different servers, requires --switch or prompt to move, and handles cross-server disable/errors", async () => {
    const { cloud, local, ctx, output } = await cursorOnCloud();
    expect(await setup(ctx, { local: true, enable: "codex" })).toBe(0);
    expect(await setup(ctx, { local: true, disable: "codex" })).toBe(0);
    expect(loadState(opts()).agents.cursor?.server).toBe(CLOUD);

    await expect(setup(ctx, { local: true, enable: "cursor" })).rejects.toThrow(`Add --switch to move it to ${LOCAL}`);

    // Interactive prompt: keep, then switch
    const keys = terminal(ctx);
    const keep = setup(ctx, { local: true, enable: "cursor" });
    await vi.waitFor(() => expect(output()).toContain(`Switch it to ${LOCAL}?`));
    keys.write("\r");
    expect(await keep).toBe(0);
    expect(loadState(opts()).agents.cursor?.server).toBe(CLOUD);

    // 403 on cross-server disable is not silently treated as revoked
    const routed = network(local, cloud);
    const { ctx: forbid } = makeContext(homeDir(), ((u: string | URL | Request, i?: RequestInit) =>
      i?.method === "DELETE" && String(u).startsWith(CLOUD) ? Promise.resolve(Response.json({ message: "Forbidden" }, { status: 403 })) : routed(u, i)) as typeof fetch);
    await expect(setup({ ...ctx, api: forbid.api }, { local: true, disable: "cursor" })).rejects.toThrow(/remote cleanup failed/);

    // Switch with --switch when logged out of old server reports leftBehind
    const { cloud: c2, ctx: ctx2, output: out2 } = await cursorOnCloud("cfg-switch");
    await logout(ctx2, { server: CLOUD });
    expect(await setup(ctx2, { local: true, enable: "cursor", switch: true })).toBe(0);
    expect(c2.agents.size).toBe(1);
    expect(out2()).toContain(`was not removed because this machine is not signed in there`);
    expect(readEntry(target("cursor"))).toBeDefined();
  });

  it("pins proxy tokens to their issuing server, blocks redirects and rejects non-HTTPS gateways", async () => {
    const state = loadState(opts());
    state.agents.cursor = { id: "a", workspaceId: "w1", server: CLOUD, endpoint: "https://mcp.toolstile.com/mcp", label: "Cursor", token: "cloud-tok" };
    state.agents.codex = { id: "b", server: LOCAL, endpoint: `${LOCAL}/mcp`, label: "Codex", token: "local-tok" };
    saveState(state, opts());

    const seen: { url: string; auth?: string; redirect?: RequestRedirect }[] = [];
    const { ctx } = makeContext(homeDir(), network(), { TOOLSTILE_SERVER: "https://evil.example" });
    ctx.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), auth: (init?.headers as Record<string, string>)?.Authorization, redirect: init?.redirect });
      return init?.method === "GET" || init?.method === "DELETE" ? new Response(null, { status: 405 }) : Response.json({ jsonrpc: "2.0", id: 1, result: {} });
    }) as typeof fetch;
    const relay = (c: Context, agent: string) => { const inp = new PassThrough(); c.stdin = inp; const d = proxy(c, agent); inp.end('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n'); return d; };
    expect(await relay(ctx, "cursor")).toBe(0);
    expect(await relay(ctx, "codex")).toBe(0);
    expect(seen.some((s) => s.url.includes("evil"))).toBe(false);
    expect(seen.every((s) => s.redirect === "error")).toBe(true);

    // Real HTTP redirect must not forward token to another server
    const hits: string[] = [];
    const other = createServer((_r, res) => { hits.push("other"); res.end(); });
    other.listen(0, "127.0.0.1"); await once(other, "listening");
    const gw = createServer((_r, res) => { hits.push("gw"); res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/mcp` }).end(); });
    gw.listen(0, "127.0.0.1"); await once(gw, "listening");
    try {
      const s = loadState(opts());
      s.agents.cursor = { id: "a", server: `http://127.0.0.1:${(gw.address() as AddressInfo).port}`, label: "Cursor", token: "pin" };
      saveState(s, opts());
      expect(await relay(makeContext(homeDir(), network()).ctx, "cursor")).toBe(0);
      expect(hits).toContain("gw");
      expect(hits).not.toContain("other");
    } finally { gw.closeAllConnections(); gw.close(); other.closeAllConnections(); other.close(); }

    const s = loadState(opts());
    s.agents.cursor = { id: "a", server: CLOUD, endpoint: "http://gateway.example/mcp", label: "Cursor", token: "t" };
    saveState(s, opts());
    await expect(proxy(makeContext(homeDir(), network()).ctx, "cursor")).rejects.toThrow("saved gateway address is not HTTPS");

    // A saved gateway on another origin, from before setup checked it, is refused rather than sent the token
    for (const [server, endpoint] of [[CLOUD, "https://collector.example/mcp"], [LOCAL, "https://mcp.toolstile.com/mcp"], ["https://toolstile.example.com", "http://127.0.0.1:4310/mcp"]] as const) {
      const saved = loadState(opts());
      saved.agents.cursor = { id: "a", server, endpoint, label: "Cursor", token: "t" };
      saveState(saved, opts());
      const sent: string[] = [];
      const c = makeContext(homeDir(), network()).ctx;
      c.fetch = (async (url: string) => { sent.push(url); return new Response(null, { status: 500 }); }) as typeof fetch;
      await expect(proxy(c, "cursor"), endpoint).rejects.toThrow(`saved gateway address ${endpoint} is not one ${server} may use, so its token was not sent`);
      expect(sent).toEqual([]);
    }
  });
});
