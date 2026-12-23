import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createSocketServer } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { alive, owner, portInUse, servesInstance, timing } from "../src/instance.js";
import { type ServerContext, start, stop, usefulOutput } from "../src/server.js";
import { style } from "../src/style.js";
import { put, read, useTempDir } from "./helpers.js";

const dir = useTempDir("toolstile-background-");
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
/** Set to a real toolstile-server to run the tests that need no special behaviour against it. */
const REAL = process.env.TOOLSTILE_TEST_SERVER;
const pids = new Set<number>();

const home = () => join(dir(), "my toolstile-server files");
const executable = () => join(home(), "toolstile-server");
/** Spaces and an accent, since process lists do not separate arguments and may rewrite other characters. */
const data = (name = "my start Données") => join(dir(), name);
const pidOf = (directory = data()) => { const pid = Number(read(join(directory, "pglite.owner"))); pids.add(pid); return pid; };

function setup() {
  mkdirSync(home(), { recursive: true });
  if (REAL) { symlinkSync(REAL, executable()); return; }
  copyFileSync(join(import.meta.dirname, "fixtures", "toolstile-server.mjs"), join(home(), "fake.mjs"));
  writeFileSync(executable(), `#!${process.execPath}\nimport("./fake.mjs");\n`);
  chmodSync(executable(), 0o755);
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return String(port);
}

// The test runner sets TEST, and CI sets CI; a server started with either cannot shut down cleanly.
const { CI: _, TEST: __, ...inherited } = process.env;
const environment = (extra: Record<string, string> = {}) => ({
  ...inherited, HOME: dir(), NO_COLOR: "1", TOOLSTILE_SERVER_HOME: home(), TOOLSTILE_DATA_DIR: data(), TOOLSTILE_CONFIG_DIR: join(dir(), "cfg"), ...extra,
});

function launchCli(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [CLI, "server", ...args], { env: environment(env), stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const done = once(child, "close").then(([status]) => ({ status: status as number | null, out, err }));
  return { child, done, err: () => err };
}
const cli = (args: string[], env?: Record<string, string>) => launchCli(args, env).done;

function runDirectly(args: string[], env: Record<string, string> = {}): ChildProcess {
  const child = spawn(executable(), args, { env: environment(env), stdio: "ignore" });
  pids.add(child.pid!);
  return child;
}

async function until(check: () => unknown) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((done) => setTimeout(done, 25));
  }
}
const answers = (port: string, path = "/live") => () => fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.ok, () => false);

function context(limits: ServerContext["limits"]) {
  const ctx: ServerContext = {
    home: dir(), env: { TOOLSTILE_SERVER_HOME: home(), TOOLSTILE_DATA_DIR: data() }, platform: process.platform, arch: process.arch,
    fetch: (...args) => fetch(...args), stdout: new PassThrough(), stderr: new PassThrough(), style: style(false), limits,
  };
  return { ctx };
}

afterEach(() => {
  for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch {}
  pids.clear();
});

describe.skipIf(process.platform === "win32")("server in the background", () => {
  it("starts, survives the CLI, says it is running, stops and starts again", async () => {
    setup();
    const port = await freePort();
    expect((await cli(["stop"])).err).toContain("No Toolstile server is running");
    const first = await cli(["start", "--port", port], { CI: "1", TEST: "1" });
    expect(first.status, first.err).toBe(0);
    const pid = pidOf();
    const setupLink = first.out.match(/\/auth\/setup#\S+/)?.[0];
    expect(first.out).toContain(`Toolstile is running at http://127.0.0.1:${port}`);
    expect(setupLink).toBeTruthy();
    expect(first.out).toContain(`npx toolstile server stop --data-dir '${data()}'`);
    expect(first.out).toContain(join(data(), "server.log"));
    expect(statSync(join(data(), "server.log")).mode & 0o777).toBe(0o600);
    expect(await answers(port)()).toBe(true);
    if (!REAL) expect(JSON.parse(read(join(data(), "env.json")))).toEqual({});

    const again = await cli(["start"]);
    expect(again.status).toBe(0);
    expect(again.out).toContain(`already running at http://127.0.0.1:${port} (process ${pid})`);
    expect(again.out).toContain("start it again to get a new one");
    expect(again.out).not.toContain("/auth/setup#");
    for (const [args, message] of [
      [["start", "--port", "1"], "already initialized"],
      [["start", "--email", "a@example.com"], "only be made while it is stopped"],
      [["start", "--foreground"], "Stop it first: npx toolstile server stop"],
      [["upgrade"], "Stop the server first"],
      [["stop", "--bogus"], "Unknown option: --bogus"],
    ] as const) {
      const refused = await cli([...args]);
      expect(refused.status, args.join(" ")).toBe(1);
      expect(refused.err).toContain(message);
    }
    expect(alive(pid)).toBe(true);

    const stopped = await cli(["stop"]);
    expect(stopped.status, stopped.err).toBe(0);
    expect(stopped.err).toContain("The server has stopped.");
    expect(stopped.err).not.toContain("ran out of time");
    expect(alive(pid)).toBe(false);
    expect(existsSync(join(data(), "pglite.owner"))).toBe(false);

    for (let i = 0; i < 2; i++) {
      const next = await cli(["start"]);
      expect(next.status, next.err).toBe(0);
      expect(next.out).toContain("/auth/setup#");
      expect(next.out).not.toContain(setupLink);
      pidOf();
      expect((await cli(["stop", "--data-dir", data()])).status).toBe(0);
    }
    expect(read(join(data(), "server.log.previous"))).toContain("/auth/setup#");
    expect(statSync(join(data(), "server.log.previous")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(data(), "server.lock"))).toBe(false);
  }, 60_000);

  it("runs one server when two starts race, also after a crash left the lock behind", async () => {
    setup();
    const port = await freePort();
    expect((await cli(["init", "--data-dir", data(), "--port", port])).status).toBe(0);
    for (const leftover of [undefined, `999999999 x y`, `${process.pid} x another start time`]) {
      if (leftover) writeFileSync(join(data(), "server.lock"), leftover);
      const results = await Promise.all([cli(["start"]), cli(["start"]), cli(["start"])]);
      const pid = pidOf();
      expect(results.map((r) => r.status), results.map((r) => r.err).join("\n")).toEqual([0, 0, 0]);
      expect(results.filter((r) => r.out.includes("Toolstile is running at"))).toHaveLength(1);
      expect(results.filter((r) => r.out.includes(`already running at http://127.0.0.1:${port} (process ${pid})`))).toHaveLength(2);
      expect((await cli(["stop"])).status).toBe(0);
      expect(alive(pid)).toBe(false);
    }
  }, 60_000);

  it("finds and stops a server that never had a request, and one in the foreground", async () => {
    setup();
    const port = await freePort();
    expect((await cli(["init", "--data-dir", data(), "--port", port])).status).toBe(0);
    const idle = runDirectly(["start", "--data-dir", data()]);
    await until(answers(port));
    await until(() => !existsSync(join(data(), "pglite.owner")));
    expect((await cli(["start"])).out).toContain(`(process ${idle.pid})`);
    expect((await cli(["stop"])).status).toBe(0);
    expect(idle.exitCode).toBe(0);

    const idleAgain = runDirectly(["start", "--data-dir", data()]);
    await until(answers(port));
    expect((await cli(["stop"])).err).toContain(`Stopping the server (process ${idleAgain.pid})`);
    expect(idleAgain.exitCode).toBe(0);

    const foreground = launchCli(["start", "--foreground"]);
    await until(answers(port));
    expect((await cli(["start"])).out).toContain("already running");
    pidOf();
    expect((await cli(["stop"])).status).toBe(0);
    expect((await foreground.done).status).toBe(0);
    expect(existsSync(join(data(), "server.lock"))).toBe(false);
  }, 60_000);

  it("does not take another instance's server, or another program, on the same port for its own", async () => {
    setup();
    const port = await freePort();
    expect((await cli(["start", "--port", port])).status).toBe(0);
    const pid = pidOf();
    const other = { TOOLSTILE_DATA_DIR: data("other") };
    const taken = await cli(["start", "--port", port], other);
    expect(taken.status).toBe(1);
    expect(taken.err).toContain(`Port ${port} on 127.0.0.1 is already in use by another program`);
    expect(existsSync(data("other"))).toBe(false);

    expect((await cli(["init", "--data-dir", data("other"), "--port", port])).status).toBe(0);
    const still = await cli(["start"], other);
    expect(still.status).toBe(1);
    expect(still.err).toContain("is already in use by another program");
    expect((await cli(["stop"], other)).err).toContain("No Toolstile server is running");
    // A copied folder brings along the ownership file, which names the first instance's server.
    writeFileSync(join(data("other"), "pglite.owner"), String(pid));
    for (const command of ["start", "stop"]) {
      const refused = await cli([command], other);
      expect(refused.status).toBe(1);
      expect(refused.err).toContain(`in use by process ${pid}, which was not started with`);
    }
    expect(alive(pid)).toBe(true);
    expect((await cli(["stop"])).status).toBe(0);
  }, 60_000);

  it("never signals a process that reused the ID of a crashed server", async () => {
    setup();
    put(join(data(), "instance.json"), { origin: "http://127.0.0.1:1", host: "127.0.0.1", port: 1 });
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    pids.add(bystander.pid!);
    writeFileSync(join(data(), "pglite.owner"), String(bystander.pid));
    const stopped = await cli(["stop"]);
    expect(stopped.status).toBe(0);
    expect(stopped.err).toContain("No Toolstile server is running");
    const started = await cli(["start"]);
    expect(started.status).toBe(1);
    expect(started.err).toContain("does not look like a Toolstile server");
    expect(bystander.exitCode).toBe(null);
    expect(alive(bystander.pid!)).toBe(true);
  }, 30_000);

  it("leaves a server started without --data-dir to whoever started it", async () => {
    setup();
    const port = await freePort();
    expect((await cli(["init", "--data-dir", data(), "--port", port])).status).toBe(0);
    const direct = runDirectly(["start"]);
    await until(answers(port));
    const stopped = await cli(["stop"]);
    expect(stopped.status).toBe(1);
    expect(stopped.err).toContain("Stop it the way it was started");
    expect(direct.exitCode).toBe(null);
    direct.kill("SIGTERM");
    await once(direct, "exit");
  }, 30_000);

  it("prints the invitation and no setup link for an instance other people reach", async () => {
    setup();
    const port = await freePort();
    const started = await cli(["start", "--origin", "https://tools.example.com", "--port", port, "--email", "you@example.com"]);
    expect(started.status, started.err).toBe(0);
    pidOf();
    expect(started.out).toContain("Invitation (valid 24 hours)");
    expect(started.out).toContain("Toolstile is running at https://tools.example.com");
    expect(started.out).toContain("claude mcp add --transport http toolstile https://tools.example.com/mcp");
    expect(started.out).not.toMatch(/setup#|No account exists/);
    expect((await cli(["stop"])).status).toBe(0);
  }, 30_000);

  it("recovers after the server was killed", async () => {
    setup();
    expect((await cli(["start", "--port", await freePort()])).status).toBe(0);
    const pid = pidOf();
    process.kill(pid, "SIGKILL");
    await until(() => !alive(pid));
    expect((await cli(["stop"])).err).toContain("No Toolstile server is running");
    expect((await cli(["start"])).status).toBe(0);
    expect(pidOf()).not.toBe(pid);
    expect((await cli(["stop"])).status).toBe(0);
  }, 30_000);

  it.skipIf(REAL)("reports a crash, a timeout and an interrupted start, and leaves nothing running", async () => {
    setup();
    const port = await freePort();
    const crashed = await cli(["start", "--port", port], { FAKE_SERVER: "crash" });
    expect(crashed.status).toBe(1);
    expect(crashed.err).toContain("it exited with code 3");
    expect(crashed.err).toContain("  error: something broke");
    expect(crashed.err).not.toContain("at somewhere");
    expect(crashed.err).toContain(join(data(), "server.log"));

    const interrupted = launchCli(["start"], { FAKE_SERVER: "silent" });
    await until(() => existsSync(join(data(), "env.json")));
    interrupted.child.kill("SIGINT");
    const result = await interrupted.done;
    expect(result.status).toBe(1);
    expect(result.err).toContain("Interrupted, so the server was stopped");

    const { ctx } = context({ startMs: 800 });
    process.env.FAKE_SERVER = "silent";
    try { await expect(start(ctx, [])).rejects.toThrow(/did not answer within 0.8 seconds, so it was stopped/); }
    finally { delete process.env.FAKE_SERVER; }
    expect(existsSync(join(data(), "server.lock"))).toBe(false);
    expect(owner(data())).toBeUndefined();
    expect(await answers(port)()).toBe(false);
  }, 30_000);

  it.skipIf(REAL)("does not kill a server that will not stop", async () => {
    setup();
    expect((await cli(["start", "--port", await freePort()], { FAKE_SERVER: "stubborn" })).status).toBe(0);
    const pid = pidOf();
    const { ctx } = context({ stopMs: 300 });
    await expect(stop(ctx, [])).rejects.toThrow(/still running 0.3 seconds after it was asked to stop. It was not killed/);
    expect(alive(pid)).toBe(true);
    expect(existsSync(join(data(), "server.lock"))).toBe(false);
  }, 30_000);

  it.skipIf(REAL)("says so when the server prints no setup link, and never asks the server through a proxy", async () => {
    setup();
    const started = await cli(["start", "--port", await freePort()], { FAKE_SERVER: "linkless" });
    expect(started.status, started.err).toBe(0);
    pidOf();
    expect(started.out).toContain("or stop the server and start it again to get a new one");
    expect((await cli(["stop"])).status).toBe(0);
    // With this variable Node.js sends requests through the proxy, which would make a running server look down.
    const proxy = { http_proxy: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" };
    const proxied = await cli(["start"], { FAKE_SERVER: "linkless", ...proxy });
    expect(proxied.status, proxied.err).toBe(0);
    pidOf();
    expect((await cli(["start"], proxy)).out).toContain("already running");
    expect(started.out).toContain("Toolstile is running at http://127.0.0.1:");
    expect(started.out).toContain("has not printed a setup link");
    expect(started.out).not.toContain("NO_PROXY");
    expect(proxied.out).toContain("NO_PROXY=127.0.0.1,localhost");
    expect((await cli(["stop"])).status).toBe(0);
  }, 30_000);

  it.skipIf(REAL)("reports a port that is taken while the server starts", async () => {
    setup();
    const port = await freePort();
    // An HTTPS origin prints no link, so nothing but the server's own output tells whose answer it is.
    expect((await cli(["init", "--data-dir", data(), "--origin", "https://tools.example.com", "--port", port])).status).toBe(0);
    const starting = launchCli(["start"], { FAKE_MIGRATION_MS: "6500" });
    await until(() => existsSync(join(data(), "pglite.owner")));
    const thief = createServer((_, response) => response.end("{}")).listen(Number(port), "127.0.0.1");
    await once(thief, "listening");
    try {
      const result = await starting.done;
      expect(result.status).toBe(1);
      expect(result.out).not.toContain("is running at");
      expect(result.err).toContain(`Is port ${port} in use?`);
      expect(owner(data())).toBeUndefined();
    } finally { thief.close(); }
  }, 30_000);

  it("sees a port taken through a wildcard or a specific address", async () => {
    for (const [listen, ask] of [["127.0.0.1", "0.0.0.0"], ["0.0.0.0", "127.0.0.1"], ["127.0.0.1", "127.0.0.1"]] as const) {
      const server = createSocketServer().listen(0, listen);
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      expect(await portInUse({ host: ask, port }), `${listen} ${ask}`).toBe(true);
      server.close();
      await once(server, "close");
      expect(await portInUse({ host: ask, port })).toBe(false);
    }
  });

  it.skipIf(REAL)("waits for a server that is still shutting down, then starts a new one", async () => {
    setup();
    expect((await cli(["start", "--port", await freePort()], { FAKE_SERVER: "slow-stop" })).status).toBe(0);
    const old = pidOf();
    process.kill(old, "SIGTERM");
    const next = await cli(["start"]);
    expect(next.status, next.err).toBe(0);
    expect(next.out).toContain("Toolstile is running at");
    expect(alive(old)).toBe(false);
    expect(pidOf()).not.toBe(old);

    const [first, second] = await Promise.all([cli(["stop"]), cli(["stop"])]);
    expect([first.status, second.status]).toEqual([0, 0]);
  }, 30_000);

  it.skipIf(REAL)("reports and stops a foreground server that does not answer", async () => {
    setup();
    const port = await freePort();
    const foreground = launchCli(["start", "--foreground", "--port", port], { FAKE_SERVER: "hung" });
    await until(answers(port));
    const { ctx } = context({ stopMs: 500 });
    const { healthMs } = timing;
    timing.healthMs = 300;
    try {
      await expect(start(ctx, [])).rejects.toThrow(/has not answered for 0.5 seconds. Wait for it, or stop it/);
      expect(await stop(context({}).ctx, [])).toBe(0);
    } finally { timing.healthMs = healthMs; }
    expect((await foreground.done).status).toBe(0);
  }, 40_000);

  it.skipIf(REAL)("keeps a start out while upgrade works, and starts the new version after it", async () => {
    setup();
    expect((await cli(["init", "--data-dir", data(), "--port", await freePort()])).status).toBe(0);
    const from = join(home(), "new-server");
    copyFileSync(executable(), from);
    const upgrading = launchCli(["upgrade", "--from", from], { FAKE_BACKUP_MS: "1000" });
    await until(() => existsSync(join(data(), "server.lock")));
    const started = await cli(["start"]);
    expect(started.status, started.err).toBe(0);
    expect(started.err).toContain("Waiting for another toolstile server command");
    pidOf();
    expect(existsSync(`${executable()}.previous`)).toBe(true);
    expect((await upgrading.done).status).toBe(0);
    expect((await cli(["stop"])).status).toBe(0);
  }, 30_000);

  it("recognises a folder given through a symlink or in another case", () => {
    mkdirSync(data("Real"));
    symlinkSync(data("Real"), data("link"));
    const command = `/x/toolstile-server start --data-dir ${data("Real")}`;
    expect(servesInstance(command, data("link"))).toBe(true);
    expect(servesInstance(command, data("real"))).toBe(existsSync(data("real")));
    expect(servesInstance(command, data("other"))).toBe(false);
  });

  it("recognises only this instance's server by its command line", () => {
    const at = "/srv/a b";
    for (const [command, matches] of [
      ["/x/toolstile-server/toolstile-server start --data-dir /srv/a b", true],
      ["node /x/toolstile-server start --data-dir=/srv/a b", true],
      ["/x/toolstile-server-linux-x64 start --other --data-dir /srv/a b", true],
      ["/x/toolstile-server start --data-dir /srv/a b --port 1", false],
      ["/x/toolstile-server --data-dir /srv/a b start", false],
      ["/x/my toolstile-server files/toolstile-server start --data-dir /srv/a b", true],
      ["/x/toolstile-server start --data-dir /srv/a", false],
      ["/x/toolstile-server start --data-dir /srv/a b c", false],
      ["/x/toolstile-server start", false],
      ["/x/toolstile-server backup /tmp/start --data-dir /srv/a b", false],
      ["/x/toolstile server start --data-dir /srv/a b", false],
      ["vim /x/toolstile-server", false],
    ] as const) expect(servesInstance(command, at), command).toBe(matches);
    for (const odd of ["/srv/my start dir", "/srv/a --b", "/srv/--data-dir x"]) {
      expect(servesInstance(`/x/toolstile-server start --data-dir ${odd}`, odd)).toBe(true);
      expect(servesInstance(`/x/toolstile-server start --data-dir ${odd}`, odd.split(" ")[0]!)).toBe(false);
    }
  });

  it("keeps the telling lines of a failed start", () => {
    const log = "Migrations applied\n433 | code\n  ^\nerror: Is port 1 in use?\n   at x (y:1)\n\nToolstile is running at http://127.0.0.1:1\n\n  http://127.0.0.1:1/auth/setup#secret\nlast words\n";
    expect(usefulOutput(log)).toBe("  Migrations applied\n  error: Is port 1 in use?\n  last words");
  });
});
