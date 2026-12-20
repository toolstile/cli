import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, type Writable } from "node:stream";
import { afterEach, beforeEach } from "vite-plus/test";
import { targets } from "../src/agents.js";
import { type Api, createApi } from "../src/api.js";
import type { Context } from "../src/commands.js";
import { runProxy } from "../src/proxy.js";
import { style } from "../src/report.js";

export const CLOUD = "https://app.toolstile.com";
export const LOCAL = "http://127.0.0.1:4310";
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
export const GITHUB_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
export const API_KEY = "Bearer " + "q8W7e6R5t4Y3u2I1o0P9a8S7d6F5";
export const OPENAI_KEY = "sk-proj-" + "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe";
export const BEARER = "trg_" + "q8W7e6R5t4Y3u2I1o0P9a8S7d6F5";

export function put(path: string, content: unknown, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  if (mode !== undefined) chmodSync(path, mode);
}

export const read = (path: string) => readFileSync(path, "utf8");
export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

export function useTempDir(prefix: string) {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), prefix)); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  return () => dir;
}

export function useTestHome(prefix: string) {
  const homeDir = useTempDir(prefix);
  const env = (extra: Record<string, string> = {}) => ({ TOOLSTILE_CONFIG_DIR: join(homeDir(), "cfg"), ...extra });
  const opts = () => ({ home: homeDir(), env: env() });
  const target = (client: string) => targets({ home: homeDir(), platform: "linux", env: {} }).find((t) => t.client === client)!;
  return { homeDir, env, opts, target };
}

export function runCli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const { TOOLSTILE_URL: _, TOOLSTILE_SERVER: __, ...inherited } = process.env;
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...inherited, HOME: home, USERPROFILE: home, NO_COLOR: "1", ...extraEnv },
    encoding: "utf8",
  });
}

export function gate() {
  let hit!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => { hit = r; });
  const held = new Promise<void>((r) => { release = r; });
  return { reached, release, pause: () => { hit(); return held; } };
}

export const jsonResp = (body: unknown, session?: string) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...(session ? { "mcp-session-id": session } : {}) },
  });

export function proxyHarness(fetcher: typeof fetch, output: Writable = new PassThrough()) {
  const input = new PassThrough();
  let text = "";
  if (output instanceof PassThrough) output.on("data", (chunk) => { text += chunk; });
  const done = runProxy({ input, output, fetch: fetcher, endpoint: "https://gateway.invalid/mcp", token: "fixture", log: () => {} });
  return { input, done, messages: () => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

export interface Recorded { method: string; url: URL; body: Record<string, unknown> | undefined; auth: string | undefined; }

export function fakeServer(
  origin: string,
  options: { edition?: "cloud" | "self-hosted"; email?: string; mcpUrl?: string; requireSession?: boolean; idPrefix?: string } = {},
) {
  const selfHosted = options.edition === "self-hosted";
  const requireSession = options.requireSession ?? true;
  const idPrefix = options.idPrefix ?? "agent-";
  const requests: Recorded[] = [];
  const agents = new Map<string, string>();
  const host = new URL(origin).host;
  let issued = 0, next = 0, session = "";
  const handle = async (url: URL, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const auth = (init.headers as Record<string, string> | undefined)?.Authorization;
    requests.push({ method, url, body, auth });
    const path = url.pathname;
    const page = selfHosted ? "/auth/device" : "/device";
    if (path === "/api/auth/device/code")
      return Response.json({ device_code: "dc", user_code: "ABCDEFGH", verification_uri: `${origin}${page}`, verification_uri_complete: `${origin}${page}?user_code=ABCDEFGH`, expires_in: 600, interval: 1 });
    if (path === "/api/auth/device/token") { session = `session-${host}-${++issued}`; return Response.json({ access_token: session, expires_in: 3600 }); }
    if (requireSession && (!session || auth !== `Bearer ${session}`)) return Response.json({ message: "Unauthorized" }, { status: 401 });
    const workspaceId = url.searchParams.get("workspaceId") ?? body?.workspaceId;
    if (path.startsWith("/api/cli/") && path !== "/api/cli/account" && path !== "/api/cli/sign-out") {
      if (selfHosted && workspaceId != null) return Response.json({ message: "No workspaces here" }, { status: 400 });
      if (!selfHosted && workspaceId !== "w1") return Response.json({ message: "workspaceId required" }, { status: 400 });
    }
    if (path === "/api/cli/account")
      return Response.json({
        email: options.email ?? `me@${host}`, name: "Me", expiresAt: "2030-01-01T00:00:00.000Z",
        ...(options.edition ? { edition: options.edition } : {}), ...(options.mcpUrl ? { mcpUrl: options.mcpUrl } : {}),
        workspaces: selfHosted ? [] : [{ id: "w1", slug: "personal", name: "Personal", personal: true }],
      });
    if (path === "/api/cli/sign-out") { session = ""; return new Response(null, { status: 204 }); }
    if (path === "/api/cli/device") return Response.json({ id: body?.id ?? `device-${host}`, label: body?.label });
    if (path === "/api/cli/agents" && method === "GET") return Response.json({ agents: [...agents].map(([id, label]) => ({ id, label })) });
    if (path === "/api/cli/agents" && method === "POST") {
      const id = `${idPrefix}${++next}`;
      agents.set(id, String(body?.label));
      return Response.json({ id, label: body?.label, token: `token-${host}-${id}` });
    }
    if (path.startsWith("/api/cli/agents/") && method === "DELETE") {
      const id = decodeURIComponent(path.slice("/api/cli/agents/".length));
      return agents.delete(id) ? new Response(null, { status: 204 }) : Response.json({ message: "Not found" }, { status: 404 });
    }
    return Response.json({ message: "Not found" }, { status: 404 });
  };
  return { origin, requests, agents, handle, session: () => session };
}

export type FakeServer = ReturnType<typeof fakeServer>;

export const network = (...servers: FakeServer[]): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const server = servers.find((s) => s.origin === url.origin);
    if (!server) throw new TypeError("fetch failed");
    return server.handle(url, init ?? {});
  }) as typeof fetch;

export function fakeApi(overrides: Partial<Api> = {}) {
  const srv = fakeServer(CLOUD, { email: "me@test.invalid", requireSession: false, idPrefix: "a" });
  const base = createApi(CLOUD, network(srv));
  const calls: string[] = [];
  const api: Api = {
    ...base,
    deviceToken: async () => ({ access_token: "session", expires_in: 1 }),
    signOut: async (t) => { await base.signOut(t); calls.push("signOut"); },
    device: async (t, input) => { calls.push(`device:${input.label}`); return base.device(t, input); },
    addAgent: async (t, input) => { const r = await base.addAgent(t, input); calls.push(`add:${input.label}`); return r; },
    removeAgent: async (t, w, id) => { await base.removeAgent(t, w, id); calls.push(`remove:${id}`); },
    ...overrides,
  };
  return { api, calls, agents: srv.agents };
}

export function makeContext(home: string, apiOrFetch: Api | typeof fetch, extraEnv: Record<string, string> = {}) {
  let out = "", err = "";
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const ctx: Context = {
    home,
    platform: "linux",
    env: { TOOLSTILE_CONFIG_DIR: join(home, "cfg"), ...extraEnv },
    version: "0.2.0",
    api: typeof apiOrFetch === "function" ? (server) => createApi(server, apiOrFetch) : () => apiOrFetch,
    stdin: new PassThrough(),
    stdout,
    stderr,
    style: style(false),
    sleep: async () => {},
    hostname: () => "build-mac.local",
    openBrowser: () => {},
  };
  return { ctx, output: () => out, errors: () => err };
}

export function terminal(ctx: Context) {
  ctx.stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode() {} });
  ctx.stdout = Object.assign(ctx.stdout as PassThrough, { isTTY: true, columns: 120, rows: 40 });
  return ctx.stdin as PassThrough;
}
