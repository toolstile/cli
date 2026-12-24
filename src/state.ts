import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWrite, fileText, withFileLock } from "./file-lock.js";
import { isObject } from "./json.js";
import { DEFAULT_SERVER, secureScheme } from "./servers.js";
import type { ClientId } from "./types.js";

const DEFAULT_MCP_URL = "https://mcp.toolstile.com/mcp";
const LEGACY_SERVER = "https://toolstile.com";

export type Edition = "cloud" | "self-hosted";

export interface AgentLink {
  id: string;
  workspaceId?: string;
  /** The device it was added under. Missing in files from older versions. */
  deviceId?: string;
  server: string;
  endpoint?: string;
  label: string;
  token: string;
}

export interface Session {
  token: string;
  email: string;
  expiresAt: string;
}

export interface ServerState {
  edition?: Edition;
  session?: Session;
  workspace?: { id: string; slug: string; name: string };
  device?: { id: string; label: string };
}

export interface State {
  version: 2;
  current: string;
  servers: Record<string, ServerState>;
  agents: Partial<Record<ClientId, AgentLink>>;
}

export interface StateEnv {
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

export function stateDir({ home = homedir(), env = process.env, platform = process.platform }: StateEnv = {}): string {
  if (env.TOOLSTILE_CONFIG_DIR) return env.TOOLSTILE_CONFIG_DIR;
  return join(platform === "win32" ? env.APPDATA ?? join(home, "AppData", "Roaming") : env.XDG_CONFIG_HOME ?? join(home, ".config"), "toolstile");
}

export const statePath = (opts?: StateEnv) => join(stateDir(opts), "credentials.json");

export const serverEntry = (state: State, server: string): ServerState => (state.servers[server] ??= {});

/** Sets the device this machine is on a server. Agents added before keep the device they were added under. */
export function setDevice(state: State, server: string, device: ServerState["device"]): void {
  const entry = serverEntry(state, server);
  if (entry.device && entry.device.id !== device?.id)
    for (const link of Object.values(state.agents)) if (link?.server === server) link.deviceId ??= entry.device.id;
  entry.device = device;
}

const revisions = new WeakMap<State, string | null>();

export function loadState(opts?: StateEnv): State {
  const path = statePath(opts);
  const text = fileText(path);
  if (text === null) {
    const empty: State = { version: 2, current: DEFAULT_SERVER, servers: {}, agents: {} };
    revisions.set(empty, null);
    return empty;
  }
  let data: unknown;
  try { data = JSON.parse(text); } catch {}
  if (!isObject(data))
    throw new Error(`${path} is not valid JSON. Delete it and run toolstile auth login again.`);
  const state = upgrade(data);
  revisions.set(state, text);
  return state;
}

const assertCurrent = (state: State, path: string, requireTracked: boolean) => {
  const tracked = revisions.has(state);
  if ((requireTracked && !tracked) || (tracked && revisions.get(state) !== fileText(path)))
    throw new Error("Toolstile credentials changed in another command. Run this command again.");
};

export function withCurrentState<T>(state: State, opts: StateEnv | undefined, run: () => T): T {
  const path = statePath(opts);
  return withFileLock(path, () => {
    assertCurrent(state, path, true);
    return run();
  });
}

export function saveState(state: State, opts?: StateEnv, beforeWrite?: () => void): void {
  const path = statePath(opts);
  withFileLock(path, () => {
    assertCurrent(state, path, false);
    beforeWrite?.();
    const { version, current, servers, agents } = state;
    atomicWrite(path, `${JSON.stringify({ version, current, servers, agents }, null, 2)}\n`, 0o600);
    revisions.set(state, fileText(path));
  }, 0o700);
}

function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === value && secureScheme(url);
  } catch { return false; }
}

function upgrade(data: Record<string, unknown>): State {
  const servers: Record<string, ServerState> = {};
  if (isObject(data.servers))
    for (const [origin, entry] of Object.entries(data.servers))
      if (isOrigin(origin) && isObject(entry)) servers[origin] = entry as ServerState;
  const agents = (isObject(data.agents) ? data.agents : {}) as State["agents"];
  let current = typeof data.current === "string" && isOrigin(data.current) ? data.current : undefined;

  const legacySession = isObject(data.session) ? (data.session as Partial<Session> & { server?: unknown }) : undefined;
  const legacyServer = typeof data.server === "string" ? data.server : undefined;
  if (legacySession || legacyServer !== undefined || isObject(data.workspace) || isObject(data.device)) {
    const named = typeof legacySession?.server === "string" ? legacySession.server : legacyServer;
    const origin = named !== undefined && isOrigin(named) ? named : DEFAULT_SERVER;
    const entry = (servers[origin] ??= {});
    if (legacySession && typeof legacySession.token === "string")
      entry.session = { token: legacySession.token, email: String(legacySession.email ?? ""), expiresAt: String(legacySession.expiresAt ?? "") };
    if (isObject(data.workspace)) entry.workspace = data.workspace as ServerState["workspace"];
    if (isObject(data.device)) entry.device = data.device as ServerState["device"];
    current = origin;
  }

  if (servers[LEGACY_SERVER]) {
    servers[DEFAULT_SERVER] ??= servers[LEGACY_SERVER];
    delete servers[LEGACY_SERVER];
  }
  if (current === LEGACY_SERVER) current = DEFAULT_SERVER;
  for (const link of Object.values(agents))
    if (link?.server === LEGACY_SERVER) {
      link.server = DEFAULT_SERVER;
      link.endpoint ??= DEFAULT_MCP_URL;
    }
  return { version: 2, current: current ?? DEFAULT_SERVER, servers, agents };
}
