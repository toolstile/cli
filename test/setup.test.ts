import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { type ManualEditError, onlyEntryChanged, proxyCommand, readEntry, writeEntry } from "../src/agents.js";
import { login, setup } from "../src/commands.js";
import { loadState, saveState, statePath } from "../src/state.js";
import { CLOUD, makeContext, put, read, terminal, useTestHome } from "./helpers.js";

const { homeDir, opts, target } = useTestHome("toolstile-setup-");
const links = () => loadState(opts()).agents;

/** A server with two workspaces that finds a machine's device by the name on the approval page, as Toolstile does. */
function workspaceServer() {
  const devices = new Map<string, { id: string; label: string; revoked: boolean }>();
  const agents = new Map<string, { workspaceId: string; deviceId: string; label: string }>();
  let session = "", ids = 0, linked = "", approved = "";
  const addDevice = (label: string) => {
    const device = { id: `d${devices.size + 1}`, label, revoked: false };
    devices.set(device.id, device);
    return device;
  };
  const shown = (id: string) => {
    const device = devices.get(id);
    return device && !device.revoked ? { id: device.id, label: device.label } : undefined;
  };
  const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const auth = (init.headers as Record<string, string>).Authorization;
    if (url.pathname === "/api/auth/device/code")
      return Response.json({ device_code: "dc", user_code: "ABCDEFGH", verification_uri: `${CLOUD}/device`, verification_uri_complete: `${CLOUD}/device?user_code=ABCDEFGH`, expires_in: 600, interval: 1 });
    if (url.pathname === "/api/auth/device/token") { linked = approved; session = `s${++ids}`; return Response.json({ access_token: session }); }
    if (!session || auth !== `Bearer ${session}`) return Response.json({ message: "Unauthorized" }, { status: url.pathname.endsWith("sign-out") ? 204 : 401 });
    if (url.pathname === "/api/cli/account")
      return Response.json({
        email: "me@test.invalid", name: "Me", expiresAt: "2030-01-01T00:00:00.000Z", device: shown(linked) ?? null,
        workspaces: [{ id: "w1", slug: "personal", name: "Personal", personal: true }, { id: "w2", slug: "acme", name: "Acme", personal: false }],
      });
    if (url.pathname === "/api/cli/device") {
      const device = devices.get(body.id);
      if (device && !device.revoked) { if (body.rename) device.label = body.label; return Response.json(shown(device.id)); }
      return Response.json(shown(addDevice(body.label).id));
    }
    const workspaceId = body.workspaceId ?? url.searchParams.get("workspaceId");
    if (url.pathname === "/api/cli/agents" && method === "POST") {
      const id = `a${agents.size + 1}`;
      agents.set(id, { workspaceId, deviceId: body.deviceId, label: body.label });
      return Response.json({ id, label: body.label, token: `token-${id}` });
    }
    if (url.pathname === "/api/cli/agents") {
      const deviceId = url.searchParams.get("deviceId")!;
      return Response.json({ agents: [...agents].filter(([, a]) => a.workspaceId === workspaceId && a.deviceId === deviceId && shown(deviceId)).map(([id, a]) => ({ id, label: a.label })) });
    }
    const id = url.pathname.split("/").at(-1)!;
    if (method !== "DELETE" || agents.get(id)?.workspaceId !== workspaceId) return Response.json({ message: "Not found" }, { status: 404 });
    revoked.push(id);
    agents.delete(id);
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const revoked: string[] = [];
  return {
    fetcher, devices, agents, revoked,
    approve: (url: string) => {
      const name = new URL(url).searchParams.get("device_name")!;
      approved = ([...devices.values()].find((d) => !d.revoked && d.label.toLowerCase() === name.toLowerCase()) ?? addDevice(name)).id;
    },
    expire: () => { session = ""; },
  };
}

/** Claude Code and Cursor on in the personal workspace, on a machine named build-mac. */
async function connected() {
  const srv = workspaceServer();
  const { ctx, output, errors } = makeContext(homeDir(), srv.fetcher);
  ctx.openBrowser = srv.approve;
  for (const client of ["claude-code", "cursor", "codex"]) mkdirSync(dirname(target(client).path), { recursive: true });
  expect(await setup(ctx, { enable: "claude-code,cursor" })).toBe(0);
  const before = structuredClone(links());
  const kept = (...clients: ("claude-code" | "cursor")[]) => {
    for (const client of clients) {
      expect(links()[client]).toMatchObject({ id: before[client]!.id, token: before[client]!.token, workspaceId: "w1" });
      expect(srv.agents.has(before[client]!.id)).toBe(true);
      expect(readEntry(target(client))).toBeDefined();
    }
  };
  /** Runs setup in a terminal and answers each prompt, once it shows, with its keys. */
  const answer = async (options: Parameters<typeof setup>[1], ...prompts: [RegExp, string][]) => {
    const keys = terminal(ctx);
    const from = output().length;
    const running = setup(ctx, options);
    for (const [prompt, press] of prompts) {
      await vi.waitFor(() => expect(output().slice(from)).toMatch(prompt));
      keys.write(press);
    }
    expect(await running).toBe(0);
    return output().slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  };
  return { srv, ctx, output, errors, kept, answer };
}
const LIST = /Which agents on this machine/;
const DOWN = "\x1b[B";

describe("setup changes only the agents it is told to", () => {
  it("keeps agents in another workspace when flags name a different one", async () => {
    const { srv, ctx, output, kept } = await connected();
    expect(await setup(ctx, { workspace: "acme", enable: "codex" })).toBe(0);
    expect(links().codex?.workspaceId).toBe("w2");
    kept("claude-code", "cursor");
    expect(await setup(ctx, { workspace: "acme", disable: "codex" })).toBe(0);
    kept("claude-code", "cursor");
    expect(srv.revoked).toEqual(["a3"]);

    // A named agent in another workspace is turned off or moved there, and only that one
    expect(await setup(ctx, { workspace: "acme", disable: "cursor" })).toBe(0);
    expect(links().cursor).toBeUndefined();
    expect(output()).toContain("- Cursor  turned off");
    kept("claude-code");
    expect(await setup(ctx, { workspace: "acme", enable: "claude-code" })).toBe(0);
    expect(links()["claude-code"]?.workspaceId).toBe("w2");
    expect(output()).toContain("moved from workspace Personal");
    expect(srv.revoked).toEqual(["a3", "a2", "a1"]);
  });

  it("lists agents where they are and leaves untouched rows alone", async () => {
    const { srv, ctx, output, kept, answer } = await connected();
    expect(await setup(ctx, { workspace: "acme" })).toBe(0);
    expect(output()).toMatch(/disabled\s+cursor\s+Cursor\s+\(uses workspace Personal\)/);

    const shown = await answer({ workspace: "acme" }, [LIST, "\r"]);
    expect(shown).toMatch(/○ Claude Code {2}uses workspace Personal/);
    expect(shown).toMatch(/○ Cursor {2}uses workspace Personal/);
    expect(shown).toContain("Nothing to change.");
    kept("claude-code", "cursor");

    // Ticking a row and unticking it again is no choice either
    await answer({ workspace: "acme" }, [LIST, "  \r"]);
    kept("claude-code", "cursor");

    // Moving between workspaces asks first
    await answer({ workspace: "acme" }, [LIST, " \r"], [/Claude Code uses workspace Personal\. Switch it to workspace Acme\?/, "\r"]);
    kept("claude-code", "cursor");
    expect(srv.revoked).toEqual([]);
    await answer({ workspace: "acme" }, [LIST, " \r"], [/Switch it to workspace Acme\?/, `${DOWN}\r`]);
    expect(links()["claude-code"]?.workspaceId).toBe("w2");
    kept("cursor");

    // Unticking a ticked row turns that agent off
    const off = await answer({ workspace: "acme" }, [LIST, " \r"]);
    expect(off).toMatch(/◉ Claude Code/);
    expect(off).toContain("- Claude Code  turned off");
    expect(links()["claude-code"]).toBeUndefined();
    kept("cursor");
  });
});

describe("signing in again", () => {
  it("keeps the saved device after the hostname changed", async () => {
    const { srv, ctx, kept, answer } = await connected();
    srv.expire();
    ctx.hostname = () => "other-network.lan";
    expect(await setup(ctx, { enable: "codex" })).toBe(0);
    expect([...srv.devices.values()].map((d) => d.label)).toEqual(["build-mac"]);
    kept("claude-code", "cursor");

    srv.expire();
    await login(ctx, { browser: true });
    expect(srv.devices.size).toBe(1);

    // --device-name renames that device, also when it has to sign in first
    srv.expire();
    expect(await setup(ctx, { enable: "codex", deviceName: "desk" })).toBe(0);
    expect([...srv.devices.values()].map((d) => d.label)).toEqual(["desk"]);
    const shown = await answer({ workspace: "personal" }, [LIST, "\r"]);
    expect(shown.match(/◉/g)).toHaveLength(3);
    kept("claude-code", "cursor");
    expect(srv.revoked).toEqual([]);
  });

  it("keeps a device that was renamed in the dashboard", async () => {
    const { srv, ctx, kept } = await connected();
    srv.devices.get("d1")!.label = "Office Mac";
    // Setup learns the new name while signed in
    expect(await setup(ctx, { enable: "cursor" })).toBe(0);
    expect(loadState(opts()).servers[CLOUD]?.device).toEqual({ id: "d1", label: "Office Mac" });

    srv.devices.get("d1")!.label = "Studio Mac";
    srv.expire();
    expect(await setup(ctx, { enable: "codex" })).toBe(0);
    expect(loadState(opts()).servers[CLOUD]?.device?.id).toBe("d1");
    expect(srv.agents.get(links().codex!.id)?.deviceId).toBe("d1");
    kept("claude-code", "cursor");
  });

  it("revokes nothing when the device is gone or another name is approved", async () => {
    const { srv, ctx, kept, answer } = await connected();
    // Another name typed on the approval page: a new device, with the agents still on under the old one
    srv.expire();
    ctx.openBrowser = () => srv.approve(`${CLOUD}/device?device_name=second`);
    await login(ctx, { browser: true });
    expect(loadState(opts()).servers[CLOUD]?.device?.label).toBe("second");
    const shown = await answer({ workspace: "personal" }, [LIST, "\r"]);
    expect(shown).toMatch(/◉ Cursor {2}listed under another device/);
    expect(await setup(ctx, { workspace: "personal", enable: "cursor,codex" })).toBe(0);
    kept("claude-code", "cursor");

    // An older credentials file does not say which device an agent is under
    const state = loadState(opts());
    for (const link of Object.values(state.agents)) delete link.deviceId;
    saveState(state, opts());
    expect(await answer({ workspace: "personal" }, [LIST, "\r"])).toMatch(/○ Cursor {2}not listed under this device/);
    kept("claude-code", "cursor");

    // The server no longer knows any of the devices
    for (const device of srv.devices.values()) device.revoked = true;
    srv.expire();
    ctx.openBrowser = srv.approve;
    const credentials = links();
    expect(await answer({ workspace: "personal" }, [LIST, "\r"])).toMatch(/○ Claude Code {2}not listed under this device/);
    expect(links()).toMatchObject(credentials);
    for (const client of ["claude-code", "cursor", "codex"]) expect(readEntry(target(client))).toBeDefined();
    expect(srv.revoked).toEqual([]);
    expect(read(statePath(opts()))).toContain("token-a1");
  });
});

describe.each(["codex", "grok"] as const)("editing %s config.toml", (client) => {
  const command = (version = "0.2.0") => proxyCommand(client, version, "linux");
  const entry = (version: string) => `[mcp_servers.toolstile]\ncommand = "npx"\nargs = ["-y", "toolstile@${version}", "mcp", "proxy", "--agent", "${client}"]\n`;
  const HEAD = `# mine\nmodel = "o3"   # keep  \nnotify = [\n  ["a"]\n]\nprompt = """\n[mcp_servers.toolstile]\nnot a table""""\n\n[mcp_servers.gh]\ncommand = 'gh'\n\n`;
  const TAIL = `\n# my skills\n[[skills.config]]\npath = "/a"\n\n[[skills.config]]\npath = "/b"\n\n\n[projects."/Users/me/app[1]"]\ntrust_level = "trusted"\n[projects.'/its]'] # odd\nx = 1`;
  const refusal = (run: () => unknown) => {
    try { run(); } catch (error) { return (error as ManualEditError).message; }
    return undefined;
  };

  it("changes only the toolstile tables and backs the file up first", () => {
    const t = target(client);
    const original = `${HEAD}${entry("0.1.0")}\n[ "mcp_servers" . toolstile . env ] # ours\nA = "]"\n${TAIL}`;
    put(t.path, original, 0o644);
    expect(writeEntry(t, command())).toBe("updated");
    expect(read(t.path)).toBe(`${HEAD}${entry("0.2.0")}${TAIL}`);
    expect(statSync(t.path).mode & 0o777).toBe(0o644);
    expect(readdirSync(dirname(t.path))).toEqual(["config.toml"]);

    const [folder] = readdirSync(t.backups);
    const [file] = readdirSync(join(t.backups, folder!));
    const backup = join(t.backups, folder!, file!);
    expect(read(backup)).toBe(original);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(backup)).mode & 0o777).toBe(0o700);

    expect(writeEntry(t, command())).toBe("unchanged");
    expect(readdirSync(t.backups)).toHaveLength(1);
    expect(writeEntry(t, null)).toBe("removed");
    // One of the two blank lines around the removed table goes with it
    expect(read(t.path)).toBe(HEAD + TAIL.slice(1));
  });

  it.each([
    ["comments and blank lines at the end", `${HEAD}${TAIL}\n# last\n\n\n`],
    ["Windows line endings", `${HEAD}${TAIL}\n`.replace(/\n/g, "\r\n")],
    ["a byte order mark", `\ufeff${HEAD}`],
  ])("restores a file with %s when the agent is turned off", (_name, original) => {
    const t = target(client);
    put(t.path, original);
    expect(writeEntry(t, command())).toBe("added");
    expect(read(t.path).startsWith(original)).toBe(true);
    expect(read(t.path).replace(/\r\n/g, "").includes("\n")).toBe(!original.includes("\r\n"));
    expect(writeEntry(t, null)).toBe("removed");
    expect(read(t.path)).toBe(original);
  });

  it("refuses with a reason and leaves the file alone when it cannot edit safely", () => {
    const t = target(client);
    const proxy = `{ command = "npx", args = ["toolstile", "mcp", "proxy"] }`;
    for (const [text, reason] of [
      [`[mcp_servers]\ntoolstile = ${proxy}\n`, /written in a form setup cannot edit/],
      ["[[mcp_servers]]\na = 1\n", /mcp_servers setting is not a table/],
      ["a = \n", /could not be parsed/],
    ] as const) {
      put(t.path, text);
      expect(refusal(() => writeEntry(t, command()))).toMatch(reason);
      expect(read(t.path)).toBe(text);
    }
    put(t.path, `[mcp_servers]\ntoolstile = ${proxy}\n`);
    expect(refusal(() => writeEntry(t, null))).toMatch(/written in a form setup cannot edit/);
    const latin1 = Buffer.from("# caf\xe9\n", "latin1");
    put(t.path, "");
    writeFileSync(t.path, latin1);
    expect(refusal(() => writeEntry(t, command()))).toMatch(/not valid UTF-8/);
    expect(readFileSync(t.path)).toEqual(latin1);
    expect(existsSync(t.backups)).toBe(false);
  });

  it("refuses a JSON config that is not valid UTF-8", () => {
    const t = target("cursor");
    put(t.path, "");
    const latin1 = Buffer.from('{ "note": "caf\xe9", "mcpServers": {} }', "latin1");
    writeFileSync(t.path, latin1);
    expect(refusal(() => writeEntry(t, command()))).toMatch(/not valid UTF-8/);
    expect(writeEntry(t, null)).toBe("unchanged");
    expect(readFileSync(t.path)).toEqual(latin1);
  });

  it("compares the whole document around the entry", () => {
    const ours = { ...command() };
    const doc = (extra: object, toolstile?: object) => ({ model: "o3", mcp_servers: { gh: { command: "gh" }, ...(toolstile && { toolstile }) }, ...extra });
    expect(onlyEntryChanged(doc({}), doc({}, ours), ours)).toBe(true);
    expect(onlyEntryChanged({ a: 1, mcp_servers: { toolstile: ours } }, { a: 1 }, null)).toBe(true);
    expect(onlyEntryChanged(doc({ skills: [1] }), doc({}, ours), ours)).toBe(false);
    expect(onlyEntryChanged(doc({}), { model: "o3", mcp_servers: { toolstile: ours } }, ours)).toBe(false);
    expect(onlyEntryChanged(doc({}), doc({}, { command: "other" }), ours)).toBe(false);
    expect(onlyEntryChanged(doc({}, ours), doc({}, ours), null)).toBe(false);
  });
});
