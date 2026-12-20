import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { useTempDir } from "./helpers.js";

const dir = useTempDir("toolstile-startup-");
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const TRACE = join(import.meta.dirname, "fixtures", "trace-imports.mjs");

function loaded(args: string[]) {
  const log = join(dir(), "imports.log");
  const { TOOLSTILE_URL: _, TOOLSTILE_SERVER: __, ...inherited } = process.env;
  const result = spawnSync(process.execPath, ["--import", TRACE, CLI, ...args], {
    env: { ...inherited, HOME: dir(), USERPROFILE: dir(), TOOLSTILE_CONFIG_DIR: join(dir(), "cfg"), NO_COLOR: "1", TOOLSTILE_TRACE_IMPORTS: log },
    encoding: "utf8",
  });
  const urls = readFileSync(log, "utf8").trim().split("\n");
  const modules = urls.map((url) => (url.includes("/node_modules/") ? url.slice(url.lastIndexOf("/node_modules/") + 14) : url.split("/").slice(-2).join("/")));
  return { result, modules };
}

const HEAVY = ["dist/fix.js", "dist/server.js", "dist/commands.js", "dist/agents.js", "dist/parse.js", "dist/sources.js", "dist/checks.js", "dist/index.js", "dist/report.js", "dist/prompt.js"];
const heavy = (modules: string[]) => modules.filter((m) => HEAVY.includes(m) || /^(jsonc-parser|smol-toml)\//.test(m));

describe("startup", () => {
  it("loads only what --version, --help and mcp proxy need", () => {
    for (const args of [["--version"], ["--help"], ["mcp", "proxy", "--agent", "cursor"]]) {
      const { result, modules } = loaded(args);
      expect(modules, args.join(" ")).toContain("dist/cli.js");
      expect(heavy(modules), args.join(" ")).toEqual([]);
      if (args[0] === "mcp") {
        expect(modules).toContain("dist/proxy-command.js");
        expect(result.stderr).toContain("Cursor is not enabled on this machine");
      }
    }
  });

  it("still loads the parsers for an audit", () => {
    const { result, modules } = loaded(["audit", "--json", "--no-project"]);
    expect(result.status).toBe(0);
    expect(modules).toEqual(expect.arrayContaining(["dist/index.js", "dist/parse.js"]));
    expect(modules.some((m) => m.startsWith("jsonc-parser/"))).toBe(true);
  });
});
