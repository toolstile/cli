// Stands in for toolstile-server: the same commands, output, database ownership file and shutdown.
// Like the real one, it takes ownership on its first request, not when it starts listening.
// FAKE_SERVER=crash exits while starting; silent never listens; stubborn ignores SIGTERM;
// slow-stop drains for a while; hung accepts health requests and never answers;
// linkless never prints its address, like a server that cannot reach itself through a proxy.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const mode = process.env.FAKE_SERVER;
const dir = option("--data-dir", process.env.TOOLSTILE_DATA_DIR);
const owner = join(dir ?? "", "pglite.owner");
const release = () => { if (existsSync(owner) && readFileSync(owner, "utf8") === String(process.pid)) rmSync(owner); };

if (args[0] === "version") console.log("0.0.0-fake");
else if (args[0] === "init") {
  const port = Number(option("--port", "4310"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "instance.json"), JSON.stringify({ version: 1, origin: option("--origin", `http://127.0.0.1:${port}`), host: "127.0.0.1", port }));
  console.log(`Instance initialized in ${dir}`);
} else if (args[0] === "bootstrap") console.log(`Invitation (valid 24 hours): http://fake/${args[1]}`);
else if (args[0] === "backup") await new Promise((done) => setTimeout(done, Number(process.env.FAKE_BACKUP_MS ?? 0)));
else if (args.includes("start")) {
  const { origin, host, port } = JSON.parse(readFileSync(join(dir, "instance.json"), "utf8"));
  if (existsSync(owner)) {
    try { process.kill(Number(readFileSync(owner, "utf8")), 0); console.error("PGlite data directory is already owned"); process.exit(1); } catch {}
  }
  // Migrations open the database and close it again.
  writeFileSync(owner, String(process.pid));
  await new Promise((done) => setTimeout(done, Number(process.env.FAKE_MIGRATION_MS ?? 100)));
  release();
  console.log("Migrations applied");
  if (mode === "crash") { console.error("error: something broke\n      at somewhere (file.js:1:2)"); process.exit(3); }
  writeFileSync(join(dir, "env.json"), JSON.stringify({ CI: process.env.CI, TEST: process.env.TEST }));
  let draining = false;
  process.on("SIGTERM", () => {
    if (mode === "stubborn") return;
    if (mode === "slow-stop") {
      draining = true;
      setTimeout(() => { release(); process.exit(0); }, 1500);
      return;
    }
    release();
    process.exit(0);
  });
  if (mode === "silent") setInterval(() => {}, 1000);
  else createServer((request, response) => {
    if (request.url === "/health") {
      writeFileSync(owner, String(process.pid));
      if (mode === "hung") return;
      if (draining) response.statusCode = 503;
    }
    response.end("{}");
  }).on("error", (error) => {
    // The real one also announces its address when another program answers there, and only then exits.
    console.log(`\nToolstile is running at ${origin}\n`);
    console.error(`error: Failed to start server. Is port ${port} in use? (${error.code})`);
    process.exit(1);
  }).listen(port, host, () => {
    console.log(`Listening on: http://${host}:${port}/`);
    if (origin.startsWith("https:") || mode === "linkless") return;
    const link = existsSync(join(dir, "account")) ? "" : `\nFinish setup (link works once, expires in 15 minutes):\n  ${origin}/auth/setup#token-${process.pid}\n\nThen connect Claude Code:\n  claude mcp add --transport http toolstile ${origin}/mcp\n`;
    console.log(`\nToolstile is running at ${origin}\n${link}`);
    console.error("A line that comes after the link");
  });
}
