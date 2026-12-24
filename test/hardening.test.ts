import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { writeEntry } from "../src/agents.js";
import { createApi } from "../src/api.js";
import { boundedText, MAX_RESPONSE_BYTES } from "../src/bounds.js";
import { withFileLock, writeText } from "../src/file-lock.js";
import { inputLines, MAX_INPUT_LINE_BYTES } from "../src/proxy.js";
import { loadState, saveState } from "../src/state.js";
import { CLOUD, jsonResp, proxyHarness, read, tick, useTempDir } from "./helpers.js";

afterEach(() => vi.useRealTimers());
const tempDir = useTempDir("cli-hardening-");

it("rejects null, primitives, empty and mixed batches without losing valid requests", async () => {
  const seen: unknown[] = [];
  const p = proxyHarness((async (_u, init) => {
    const body = JSON.parse(String(init?.body)); seen.push(body);
    const list = Array.isArray(body) ? body : [body];
    return jsonResp(list.filter((m) => m.id !== undefined).map((m) => ({ jsonrpc: "2.0", id: m.id, result: {} })));
  }) as typeof fetch);
  p.input.end('null\n42\n[]\n[null,{"jsonrpc":"2.0","id":7,"method":"ping"},false]\n');
  await p.done;
  expect(p.messages().filter((m) => m.error?.code === -32600)).toHaveLength(5);
  expect(p.messages().some((m) => m.id === 7 && m.result)).toBe(true);
  expect(seen).toHaveLength(1);
});

it("bounds shutdown when DELETE, POSTs or stdout never complete", async () => {
  vi.useFakeTimers();
  let deleted = false;
  const p1 = proxyHarness((async (_u, init) => {
    if (init?.method === "DELETE") { deleted = true; return new Promise(() => {}); }
    return jsonResp({ jsonrpc: "2.0", id: 1, result: {} }, "one");
  }) as typeof fetch);
  p1.input.end('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await vi.advanceTimersByTimeAsync(3001); await p1.done;
  expect(deleted).toBe(true);

  let calls = 0;
  const p2 = proxyHarness((() => { calls++; return new Promise(() => {}); }) as typeof fetch);
  p2.input.end(Array.from({ length: 100 }, (_, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })).join("\n") + "\n");
  await vi.advanceTimersByTimeAsync(3001); await p2.done;
  expect(calls).toBeLessThanOrEqual(64);

  const p3 = proxyHarness((async () => jsonResp({ jsonrpc: "2.0", id: 1, result: {} })) as typeof fetch, new Writable({ write() {} }));
  p3.input.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await vi.advanceTimersByTimeAsync(3001); await p3.done;
});

it("bounds REST fetches, response bodies and oversized streams", async () => {
  vi.useFakeTimers();
  for (const fetcher of [() => new Promise(() => {}), async () => new Response(new ReadableStream({ start() {} }))]) {
    const req = createApi("https://api.invalid", fetcher as typeof fetch).account("fixture");
    const check = expect(req).rejects.toThrow("Could not reach");
    await vi.advanceTimersByTimeAsync(30_001); await check;
  }
  vi.useRealTimers();
  let cancelled = false;
  const res = new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(20)); }, cancel() { cancelled = true; } }));
  await expect(boundedText(res, 10)).rejects.toThrow("size limit");
  expect(cancelled).toBe(true);
});

it("rejects stale credentials, cross-process races and competing config locks", () => {
  const dir = tempDir();
  const opts = { env: { TOOLSTILE_CONFIG_DIR: dir } };
  const first = loadState(opts), second = loadState(opts);
  first.servers[CLOUD] = { device: { id: "one", label: "one" } }; saveState(first, opts);
  second.servers[CLOUD] = { device: { id: "two", label: "two" } };
  expect(() => saveState(second, opts)).toThrow("changed in another command");

  const stale = loadState(opts);
  const mod = new URL("../dist/state.js", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { loadState, saveState } = await import(${JSON.stringify(mod)});
    const opts = { env: { TOOLSTILE_CONFIG_DIR: ${JSON.stringify(dir)} } };
    const s = loadState(opts); s.servers[${JSON.stringify(CLOUD)}] = { device: { id: "other", label: "x" } }; saveState(s, opts);
  `]);
  expect(() => saveState(stale, opts)).toThrow("changed in another command");
  expect(loadState(opts).servers[CLOUD]?.device?.id).toBe("other");

  const target = { client: "cursor" as const, name: "Cursor", path: join(dir, "mcp.json"), format: "mcpServers" as const, detected: true, backups: join(dir, "backups") };
  withFileLock(target.path, () => expect(() => writeEntry(target, { command: "npx", args: ["toolstile", "mcp", "proxy"] })).toThrow("Another command"));
  writeText(target.path, "first"); writeText(target.path, "second");
  expect(() => writeText(target.path, "stale", "first")).toThrow("changed while");
  expect(read(target.path)).toBe("second");
});

it("coalesces reopen and starts a new GET after replacing an active stream", async () => {
  let opens = 0;
  const gets: string[] = [];
  const p = proxyHarness((async (_u, init) => {
    const session = (init?.headers as Record<string, string>)["Mcp-Session-Id"];
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (init?.method === "GET") {
      gets.push(session!);
      return new Response(new ReadableStream({ start(c) { init.signal?.addEventListener("abort", () => c.error(new Error("aborted")), { once: true }); } }), { headers: { "content-type": "text/event-stream" } });
    }
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") { await tick(); return jsonResp({ jsonrpc: "2.0", id: body.id, result: {} }, `session-${++opens}`); }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (session === "session-1") { await tick(); return new Response(null, { status: 404 }); }
    return jsonResp({ jsonrpc: "2.0", id: body.id, result: {} });
  }) as typeof fetch);
  p.input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  for (let i = 0; i < 10; i++) await tick();
  p.input.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n');
  for (let i = 0; i < 20; i++) await tick();
  p.input.end(); await p.done;
  expect(opens).toBe(2);
  expect(gets).toEqual(["session-1", "session-2"]);
  expect(p.messages().filter((m) => [2, 3].includes(m.id) && m.result)).toHaveLength(2);
});

it("applies stdout backpressure on SSE, enforces size limits, and relays replies up to limit", async () => {
  let release!: () => void, writes = 0;
  const p1 = proxyHarness((async () => new Response('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\ndata: {"jsonrpc":"2.0","method":"notice"}\n\n', { headers: { "content-type": "text/event-stream" } })) as typeof fetch,
    new Writable({ write(_c, _e, cb) { writes++; release = () => cb(); } }));
  p1.input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  for (let i = 0; i < 5; i++) await tick();
  expect(writes).toBe(1); release();
  for (let i = 0; i < 5; i++) await tick();
  expect(writes).toBe(2); release();
  p1.input.end(); await p1.done;

  for (const sse of [false, true]) {
    let cancelled = false;
    const p2 = proxyHarness((async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse ? `data: ${"x".repeat(MAX_RESPONSE_BYTES + 1)}` : "x".repeat(5000))); },
      cancel() { cancelled = true; },
    }), { status: sse ? 200 : 403, headers: { "content-type": sse ? "text/event-stream" : "text/plain" } })) as typeof fetch);
    p2.input.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n'); await p2.done;
    expect(cancelled).toBe(true);
    expect(p2.messages().some((m) => m.id === 1 && m.error)).toBe(true);
  }

  const big = "x".repeat(MAX_RESPONSE_BYTES - 1024);
  const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { big } });
  const p3 = proxyHarness((async () => new Response(`data: ${reply}\n\n`, { headers: { "content-type": "text/event-stream" } })) as typeof fetch);
  p3.input.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n'); await p3.done;
  expect(p3.messages().find((m) => m.id === 1)?.result).toEqual({ big });
});

it("forwards server replies/cancellations at full request capacity and during initialize", async () => {
  const releases = new Map<number, () => void>();
  const controls: unknown[] = [];
  const p = proxyHarness((async (_u, init) => {
    const parsed = JSON.parse(String(init?.body));
    const msgs = Array.isArray(parsed) ? parsed : [parsed];
    if (msgs.every((m) => m.method === undefined || m.method === "notifications/cancelled")) { controls.push(...msgs); return new Response(null, { status: 202 }); }
    const m = msgs[0];
    if (m.id === 0) return new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":"srv","method":"sampling/createMessage","params":{}}\n\n'));
      releases.set(0, () => { c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":0,"result":{}}\n\n')); c.close(); });
    } }), { headers: { "content-type": "text/event-stream" } });
    return new Promise<Response>((r) => releases.set(m.id, () => r(jsonResp({ jsonrpc: "2.0", id: m.id, result: {} }))));
  }) as typeof fetch);
  p.input.write(Array.from({ length: 64 }, (_, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" })).join("\n") + "\n");
  await vi.waitFor(() => expect(releases.size).toBe(64));
  const reply = { jsonrpc: "2.0", id: "srv", result: { content: [] } };
  const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
  p.input.write(JSON.stringify([{ jsonrpc: "2.0", id: 64, method: "ping" }, reply, cancel]) + "\n");
  await vi.waitFor(() => expect(controls).toEqual([reply, cancel]));
  expect(p.messages()).toContainEqual(expect.objectContaining({ id: 64, error: expect.objectContaining({ code: -32000 }) }));
  for (const r of releases.values()) r();
  p.input.end(); await p.done;

  let answer!: () => void, gotReply = false;
  const pInit = proxyHarness((async (_u, init) => {
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    const parsed = JSON.parse(String(init?.body));
    const m = Array.isArray(parsed) ? parsed[0] : parsed;
    if (m.method === "initialize") return new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":"srv","method":"ping"}\n\n'));
      answer = () => { c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n')); c.close(); };
    } }), { headers: { "content-type": "text/event-stream", "mcp-session-id": "init" } });
    if (m.method === "ping") return jsonResp({ jsonrpc: "2.0", id: m.id, result: {} });
    gotReply = true; answer(); return new Response(null, { status: 202 });
  }) as typeof fetch);
  pInit.input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await vi.waitFor(() => expect(pInit.messages()).toContainEqual(expect.objectContaining({ id: "srv" })));
  pInit.input.write('[{"jsonrpc":"2.0","id":2,"method":"ping"},{"jsonrpc":"2.0","id":"srv","result":{}}]\n');
  await vi.waitFor(() => expect(gotReply).toBe(true));
  pInit.input.end(); await pInit.done;
  expect(pInit.messages()).toContainEqual({ jsonrpc: "2.0", id: 2, result: {} });
});

it("bounds control floods, malformed floods, oversized stdin and batch error drain", async () => {
  let ctrlCalls = 0;
  const pCtrl = proxyHarness((() => { ctrlCalls++; return new Promise(() => {}); }) as typeof fetch);
  pCtrl.input.write(Array.from({ length: 200 }, (_, id) => JSON.stringify({ jsonrpc: "2.0", id, result: {} })).join("\n") + "\n");
  await pCtrl.done;
  expect(ctrlCalls).toBe(64);

  let badCalls = 0;
  const pBad = proxyHarness((async () => { badCalls++; return new Response(null, { status: 202 }); }) as typeof fetch, new Writable({ write() {} }));
  pBad.input.write("{\n".repeat(1000));
  await pBad.done;
  expect(badCalls).toBe(0);

  let lineCalls = 0;
  const pLine = proxyHarness((async () => { lineCalls++; return new Response(null, { status: 202 }); }) as typeof fetch);
  pLine.input.write("x".repeat(1024 * 1024 + 1));
  await pLine.done;
  expect(lineCalls).toBe(0);

  const cbs: (() => void)[] = [];
  let calls = 0;
  const pDrain = proxyHarness((async () => { calls++; return new Response("denied", { status: 403 }); }) as typeof fetch,
    new Writable({ write(_c, _e, cb) { cbs.push(cb); } }));
  pDrain.input.write(JSON.stringify(Array.from({ length: 64 }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" }))) + "\n");
  for (let i = 0; i < 10; i++) await tick();
  pDrain.input.write('{"jsonrpc":"2.0","id":99,"method":"ping"}\n');
  for (let i = 0; i < 5; i++) await tick();
  expect(calls).toBe(1);
  for (let i = 0; i < 65; i++) { cbs.shift()!(); for (let j = 0; j < 3; j++) await tick(); }
  pDrain.input.end(); await pDrain.done;
});

it("frames stdin lines by UTF-8 bytes in linear time and resets the limit on every line", async () => {
  const collect = async (chunks: (string | Buffer)[]) => { const out: string[] = []; for await (const line of inputLines(Readable.from(chunks))) out.push(line); return out; };
  const wide = "é".repeat(MAX_INPUT_LINE_BYTES / 2);
  const pieces = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
  expect(await collect([...pieces(`${wide}\n${wide}\n`, 4096), "tail"])).toEqual([wide, wide, "tail"]);
  // A multi-byte character split across chunks is decoded, and counted, once
  const split = Buffer.from(`a${"é"}\n`);
  expect(await collect([split.subarray(0, 2), split.subarray(2)])).toEqual(["aé"]);
  await expect(collect([`${wide}é`])).rejects.toThrow("Input line exceeded the size limit");
  await expect(collect([...pieces(`${"x".repeat(MAX_INPUT_LINE_BYTES)}x\n`, 1024)])).rejects.toThrow("Input line exceeded the size limit");

  // Each chunk is measured once, not the whole line so far on every chunk
  const measured = vi.spyOn(Buffer, "byteLength");
  try {
    const line = "y".repeat(MAX_INPUT_LINE_BYTES - 1);
    expect(await collect(pieces(`${line}\n`, 256))).toEqual([line]);
    const total = measured.mock.calls.reduce((sum, [value]) => sum + (typeof value === "string" ? value.length : 0), 0);
    expect(total).toBeLessThanOrEqual(MAX_INPUT_LINE_BYTES * 2);
  } finally { measured.mockRestore(); }
});

it("handles chunked SSE events, cancels rejected GET streams and exits cleanly", async () => {
  const reply = `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: "x".repeat(100_000) } })}\n\n`;
  const notice = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notice", params: {} })}\n\n`;
  const wire = notice + reply + notice;
  const chunks = Array.from({ length: Math.ceil(wire.length / 16384) }, (_, i) => wire.slice(i * 16384, (i + 1) * 16384));
  const pChunk = proxyHarness((async () => new Response(new ReadableStream({ start(c) { for (const k of chunks) c.enqueue(new TextEncoder().encode(k)); c.close(); } }), { headers: { "content-type": "text/event-stream" } })) as typeof fetch);
  pChunk.input.end('{"jsonrpc":"2.0","id":1,"method":"tools/call"}\n'); await pChunk.done;
  expect(pChunk.messages().filter((m) => m.method === "notice")).toHaveLength(2);

  let cancelled = false, signal: AbortSignal | undefined;
  const pGet = proxyHarness((async (_u, init) => {
    if (init?.method === "GET") { signal = init.signal!; return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 405 }); }
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    const m = JSON.parse(String(init?.body));
    return m.method === "initialize" ? jsonResp({ jsonrpc: "2.0", id: m.id, result: {} }, "s") : new Response(null, { status: 202 });
  }) as typeof fetch);
  pGet.input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  await vi.waitFor(() => expect(cancelled).toBe(true));
  expect(signal?.aborted).toBe(true);
  pGet.input.end(); await pGet.done;

  let getStarted = false, getClosed = false;
  const server = createServer((req, res) => {
    if (req.method === "GET") { getStarted = true; req.on("close", () => { getClosed = true; }); res.writeHead(405); res.write("no"); return; }
    if (req.method === "DELETE") { res.writeHead(204).end(); return; }
    let text = ""; req.on("data", (c) => (text += c));
    req.on("end", () => {
      const m = JSON.parse(text);
      if (m.method === "initialize") res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "f" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }));
      else res.writeHead(202).end();
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { runProxy } from ${JSON.stringify(new URL("../dist/proxy.js", import.meta.url).href)}; await runProxy({ input: process.stdin, output: process.stdout, endpoint: "http://127.0.0.1:${port}/mcp", token: "f", log: () => {} });`], { stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.resume(); child.stderr.resume();
  const exited = once(child, "exit");
  try {
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await vi.waitFor(() => expect(getStarted).toBe(true));
    child.stdin.end();
    expect(await exited).toEqual([0, null]);
    await vi.waitFor(() => expect(getClosed).toBe(true));
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    server.closeAllConnections(); server.close(); await once(server, "close");
  }
});

it("serializes config and credential removal against a second Node process", () => {
  const result = JSON.parse(execFileSync(process.execPath, [new URL("./fixtures/process-disable-race.mjs", import.meta.url).pathname], { encoding: "utf8", timeout: 10000 }));
  expect(result).toEqual({ enabling: { code: 0 }, disabling: 0, credential: "fresh", configured: true, remote: ["fresh"] });
});
