import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { audit } from "../src/index.js";
import { renderJson, renderReport, style } from "../src/report.js";
import { API_KEY, GITHUB_TOKEN, put, useTempDir } from "./helpers.js";

const homeDir = useTempDir("toolstile-secrets-");
const KEY = "q8W7e6R5t4Y3u2I1o0P9";
const PATH_KEY = "NjY0ZDk5YzMtMWE0Zi00YjJlLWE3ZDk6Q2xhdWRl";
const UUID = "3f2b8c1e-9d4a-4e6f-8b7c-1a2d3e4f5a6b";
const REMOTE = "https://mcp.example.com/mcp";
type Server = Record<string, unknown>;

function check(server: Server) {
  const home = homeDir();
  put(join(home, ".cursor", "mcp.json"), { mcpServers: { s: server } }, 0o600);
  const result = audit({ home, cwd: null, platform: "darwin", env: {} });
  return { found: result.findings.map((f) => `${f.rule} ${f.locations[0]!.pointer.replace(/^mcpServers\.s\.?/, "")}`), result, out: renderJson(result) + renderReport(result, home, style(false)) };
}
const remote = (...args: string[]): Server => ({ command: "npx", args: ["-y", "mcp-remote@0.1.30", ...args] });

describe("secrets in arguments, URLs and defaults", () => {
  const cases: [string, Server, string, string][] = [
    ["header argument", remote(REMOTE, "--header", `Authorization: ${API_KEY}`), "args[4]", API_KEY.slice(7)],
    ["header argument without a space", remote(REMOTE, "--header", `Authorization:${API_KEY}`), "args[4]", API_KEY.slice(7)],
    ["inline header argument", remote(REMOTE, `--header=X-Api-Key: ${KEY}`), "args[3]", KEY],
    ["short header flag", { command: "x", args: ["-H", `X-Auth-Token: ${KEY}`] }, "args[1]", KEY],
    ["JSON headers", { command: "x", args: ["--headers", JSON.stringify({ "X-Api-Key": KEY })] }, "args[1]", KEY],
    ["command string", { command: `npx mcp-remote@0.1.30 ${REMOTE} --header "Authorization: ${API_KEY}"` }, "command", API_KEY.slice(7)],
    ["shell string", { command: "sh", args: ["-c", `exec run --header 'X-Api-Key: ${KEY}'`] }, "args[1]", KEY],
    ["prefixed URL parameter", { url: `${REMOTE}?tavilyApiKey=${KEY}` }, "url", KEY],
    ["other prefixed URL parameter", { url: `${REMOTE}?mode=x&exaApiKey=${UUID}` }, "url", UUID],
    ["parameter of a URL argument", remote(`${REMOTE}?api_key=${KEY}`), "args[2]", KEY],
    ["parameter of a URL after a flag", { command: "x", args: [`--url=${REMOTE}?access_token=${KEY}`] }, "args[0]", KEY],
    ["parameter of a URL in env", { command: "x", env: { SERVER_URL: `${REMOTE}?apiKey=${KEY}` } }, "env.SERVER_URL", KEY],
    ["URL path", { url: `https://mcp.example.com/api/mcp/s/${PATH_KEY}/mcp` }, "url", PATH_KEY],
    ["path of a URL argument", remote(`https://mcp.example.com/${PATH_KEY}/sse`), "args[2]", PATH_KEY],
    ["UUID after a key segment", { url: `https://mcp.example.com/api/mcp/s/${UUID}/mcp` }, "url", UUID],
    ["default in env", { command: "x", env: { T: `\${T:-${GITHUB_TOKEN}}` } }, "env.T", GITHUB_TOKEN],
    ["default in a header", { url: REMOTE, headers: { Authorization: `Bearer \${T:-${KEY}}` } }, "headers.Authorization", KEY],
    ["default in an argument", { command: "x", args: [`\${MY_API_KEY:-${KEY}}`] }, "args[0]", KEY],
    ["default in a URL", { url: `${REMOTE}?api_key=\${K:-${KEY}}` }, "url", KEY],
    ["default in the ${env:} form", { command: "x", env: { T: `\${env:API_KEY:-${KEY}}` } }, "env.T", KEY],
    ["nested default", { command: "x", env: { API_TOKEN: `\${A:-\${B:-${KEY}}}` } }, "env.API_TOKEN", KEY],
  ];
  it.each(cases)("reports a %s", (_name, server, pointer, secret) => {
    const { found, out } = check(server);
    expect(found).toEqual([`plaintext-secret ${pointer}`]);
    expect(out).not.toContain(secret);
  });

  const quiet: [string, Server][] = [
    ["references without a default", {
      command: "x",
      args: ["--header", "Authorization: Bearer ${T}", "--header", "X-Api-Key:${env:KEY}", "-H", "Authorization: Bearer $TOKEN", `${REMOTE}?api_key=\${KEY}`, "postgres://${DB_USER}:${DB_PASS}@db.example.com/app"],
      env: { API_TOKEN: "${A:-${B}}", PASSWORD: "${USER}:${PASS}", OTHER_TOKEN: "${T:-}", INPUT_TOKEN: "${input:my-secret-token}" },
    }],
    ["references in URLs and headers", { url: "https://${HOST}/s/${MCP_KEY}/mcp?exaApiKey=${env:EXA_API_KEY}", headers: { Authorization: "ApiKey ${T}", "X-Api-Key": "{env:KEY}" } }],
    ["placeholders", {
      command: "x",
      args: ["--header", "Authorization: Bearer <your-token>", "--header", "X-Api-Key: YOUR_API_KEY", `${REMOTE}?api_key=YOUR_API_KEY`, `${REMOTE}/s/xxxxxxxxxxxxxxxxxxxx`],
      env: { T: `\${T:-ghp_${"x".repeat(36)}}`, API_TOKEN: "${API_TOKEN:-changeme}", MY_TOKEN: `\${MY_TOKEN:-ghp_${"x".repeat(36)}}`, X_KEY: "sk-your-api-key" },
    }],
    ["public IDs", {
      command: "x",
      args: [
        "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit",
        `https://mcp.example.com/projects/${UUID}/mcp?client_id=${KEY}&public_key=${KEY}&page_token=${KEY}`,
        "https://github.com/acme/tools/tree/5c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d",
        "https://models.example.com/DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf",
        "--header", "X-Author-Email: someone1@example.com", "--header", `X-Client-Id: ${KEY}`,
      ],
    }],
  ];
  it.each(quiet)("stays quiet about %s", (_name, server) => expect(check(server).found).toEqual([]));

  it("counts one secret pasted as a header and as an argument once", () => {
    const { result } = check({ ...remote(REMOTE, "--header", `Authorization: ${API_KEY}`), env: { MY_TOKEN: API_KEY.slice(7) } });
    expect(result.findings.map((f) => [f.locations.length, f.weight])).toEqual([[2, 10]]);
  });

  it.each(["allletterpass", "s3cret", "hunter"])("hides %s when it is also the server's name", (secret) => {
    const home = homeDir();
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { [secret]: { command: "npx", args: ["db-mcp"], env: { DB: `postgres://app:${secret}@db.example.com/app` } } } }, 0o600);
    const result = audit({ home, cwd: null, platform: "darwin", env: {} });
    expect(result.findings.map((f) => f.rule)).toEqual(["plaintext-secret", "unpinned-package"]);
    expect(renderJson(result) + renderReport(result, home, style(false))).not.toContain(secret);
  });

  const named = (name: string, server: Server) => {
    const home = homeDir();
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { [name]: server } }, 0o600);
    const result = audit({ home, cwd: null, platform: "darwin", env: {} });
    expect(result.findings.map((f) => f.rule)).toContain("plaintext-secret");
    return renderJson(result) + renderReport(result, home, style(false));
  };
  const db = (password: string): Server => ({ command: "npx", args: ["db-mcp"], env: { DB: `postgres://app:${password}@db.example.com/app` } });

  it.each([["s3cret", "prod_s3cret"], ["hunter", "myhunterdb"], ["abc", "x-abc1"], ["a.b$c", "prod_a.b$c"]])("hides %s inside the server name %s", (secret, name) => {
    const out = named(name, db(secret));
    expect(out).not.toContain(secret);
    expect(out).toContain("••••");
  });

  it.each(["args", "env", "server", "file", "plain"])("leaves the report's own words alone when the password is %s", (secret) => {
    const strip = (out: string) => out.replace(/\/\S*mcp\.json/g, "FILE");
    expect(strip(named("main", db(secret)))).toBe(strip(named("main", db("q9-zz"))));
  });

  const two = ["firstvaluexyz", "secondvaluexyz"] as const;
  it.each<[string, Server]>([
    ["JSON headers", { command: "x", args: ["--headers", JSON.stringify({ "X-Api-Key": two[0], "X-Auth-Token": two[1] })] }],
    ["URLs in one argument", { command: "x", args: [`https://a.example.com/?token=${two[0]} https://b.example.com/?token=${two[1]}`] }],
    ["defaults in one value", { command: "x", env: { PAIR: `\${A_TOKEN:-${two[0]}},\${B_TOKEN:-${two[1]}}` } }],
    ["passwords in one value", { command: "x", env: { DBS: `postgres://a:${two[0]}@h/a,postgres://a:${two[1]}@h/b` } }],
    ["parts around a reference", { command: "x", env: { MY_TOKEN: `${two[0]}\${MID}${two[1]}` } }],
    ["a header and a URL in one script", { command: "sh", args: ["-c", `x --header 'X-Api-Key: ${two[0]}' 'https://b.example.com/?token=${two[1]}'`] }],
  ])("hides both secrets of %s", (_name, server) => {
    const out = named(`${two[0]}-${two[1]}`, server);
    for (const secret of two) expect(out).not.toContain(secret);
  });

  it("keeps names readable when the password is a default such as postgres", () => {
    const { out } = check({ command: "npx", args: ["server-postgres"], env: { DB: "postgres://postgres:postgres@localhost/db" } });
    expect(out).toContain("server-postgres");
  });

  it("hides a secret that is read as an image name", () => {
    const { out } = check({ command: "docker", args: ["run", "--registry-token", "hunter-value-42", "acme/mcp:1.0.0"] });
    expect(out).toContain("Plaintext secrets");
    expect(out).not.toContain("hunter-value-42");
  });
});

describe("http servers behind mcp-remote", () => {
  it.each<[string, Server, string]>([
    ["arguments", remote("http://mcp.example.com/sse", "--allow-http"), "args[2]"],
    ["a Windows wrapper", { command: "cmd", args: ["/c", "npx", "mcp-remote@0.1.30", "http://mcp.example.com/sse"] }, "args[3]"],
    ["a script path", { command: "node", args: ["/opt/node_modules/mcp-remote/dist/proxy.js", "http://mcp.example.com/sse"] }, "args[1]"],
    ["a shell script", { command: "sh", args: ["-c", "cd /srv && exec npx mcp-remote@0.1.30 'http://mcp.example.com/sse' --allow-http"] }, "args[1]"],
    ["a shell command string", { command: 'bash -lc "npx mcp-remote@0.1.30 http://mcp.example.com/sse"' }, "command"],
    ["a command string", { command: "npx mcp-remote@0.1.30 http://mcp.example.com/sse" }, "command"],
    ["a default", remote("${MCP_URL:-http://mcp.example.com/sse}"), "args[2]"],
  ])("reports %s", (_name, server, pointer) => {
    const { found, result } = check(server);
    expect(found).toEqual([`insecure-transport ${pointer}`]);
    expect(result.findings[0]!.note).toBe("http://mcp.example.com");
  });

  it.each(["https://mcp.example.com/sse", "http://localhost:3000/sse", "http://127.0.0.1:3000/sse", "http://[::1]:3000/sse", "http://web.localhost:7000/sse"])("allows %s", (url) =>
    expect(check(remote(url)).found).toEqual([]));
  it.each([
    ["a quoted cookie", `npx mcp-remote@0.1.30 --header "Cookie: a=1;b=2" http://mcp.example.com/sse`],
    ["an escaped semicolon", `npx mcp-remote@0.1.30 --header Cookie:a=1\\;b=2 http://mcp.example.com/sse`],
    ["a variable", `URL=http://mcp.example.com/sse; exec npx mcp-remote@0.1.30 "$URL"`],
    ["a substitution", `npx mcp-remote@0.1.30 --header "X-Id: $(id -u)" 'http://mcp.example.com/sse'`],
  ])("reports a script with %s", (_name, text) =>
    expect(check({ command: "sh", args: ["-c", text] }).found).toEqual(["insecure-transport args[1]"]));
  it("allows localhost in a script it cannot split", () =>
    expect(check({ command: "sh", args: ["-c", 'npx mcp-remote@0.1.30 "$URL" # http://localhost:3000/sse'] }).found).toEqual([]));

  it("ignores an http:// argument of another program", () =>
    expect(check({ command: "scan", args: ["http://mcp.example.com/"] }).found).toEqual([]));
});

describe("container options", () => {
  const image = "ghcr.io/acme/mcp:1.0.0";
  const container = (command: string, ...args: string[]) => check({ command, args: ["run", "-i", "--rm", ...args] });
  it.each([
    [["--network", "host", image], "--network=host"],
    [["--net", "host", image], "--net=host"],
    [["--network=host", image], "--network=host"],
    [["--cap-drop", "ALL", "--privileged", image], "--privileged"],
    [["--privileged=true", image], "--privileged"],
    [["-v", "/var/run/docker.sock:/var/run/docker.sock", image], "the Docker socket"],
    [["--volume=/run/podman/podman.sock:/s", image], "the Podman socket"],
    [["--mount", "type=bind,src=/var/run/docker.sock,dst=/s", image], "the Docker socket"],
  ])("reports %j with docker and podman", (args, note) => {
    for (const command of ["docker", "podman"]) {
      const risky = container(command, ...args).result.findings.filter((f) => f.rule === "privileged-container");
      expect(risky.map((f) => f.note), command).toEqual([note]);
    }
  });
  const script = (text: string) => check({ command: "sh", args: ["-c", text] }).found;
  it.each([
    ["a quoted semicolon", `docker run -e "A=x;y" --privileged ${image}`],
    ["quoted operators", `docker run -e 'A=x|y&&z' --network host ${image}`],
    ["an escaped semicolon", `docker run -e A=x\\;y --privileged ${image}`],
    ["an escaped quote", `docker run -e "A=\\"x;y" --privileged ${image}`],
    ["a continued line", `docker run \\\n  --privileged ${image}`],
    ["a quoted option", `docker run --network "host" ${image}`],
    ["a semicolon in a default", `docker run -e A=\${A:-x;y} --privileged ${image}`],
    ["a condition", `if true; then docker run --privileged ${image}; fi`],
    ["a nested shell", `exec bash -c "docker run -e 'A=x;y' --privileged ${image}"`],
    ["a redirect", `docker run 2>&1 2> /dev/null >/tmp/log --privileged ${image}`],
    ["a substitution", `docker run -v $(pwd):/w --privileged ${image}`],
    ["options in a variable", `docker run $OPTS --privileged ${image}`],
    ["an open quote", `docker run -e "A=x --privileged ${image}`],
    ["eval", `eval "docker run --privileged ${image}"`],
  ])("reports a container behind %s", (_name, text) => expect(script(text)).toEqual(["privileged-container args"]));
  it.each([
    ["another command's option", `docker run ${image}; other --privileged`],
    ["a quoted value", `docker run -e "A=x; --privileged" ${image}`],
    ["a comment", `docker run ${image} # not --privileged`],
    ["a substitution without risky options", `docker run -v "$(pwd):/w" ${image}`],
    ["a switched off option", `docker run -v $(pwd):/w --privileged=false --network bridge ${image}`],
  ])("allows %s in a script", (_name, text) => expect(script(text)).toEqual([]));
  it("reads escaped quotes in a command string", () =>
    expect(check({ command: `sh -c "docker run -e \\"A=x;y\\" --privileged ${image}"` }).found).toEqual(["privileged-container command"]));

  it("reads a container started from a shell script", () =>
    expect(check({ command: "bash", args: ["-c", `podman pull ${image} && FOO=1 exec podman run -i --network host ${image}`] }).found).toEqual(["privileged-container args"]));
  it.each([
    [["--network", "bridge", image]],
    [["--network", "host-only", "--name", "host", image]],
    [["--privileged=false", image]],
    [[image, "--privileged", "--network", "host"]],
  ])("allows %j", (args) => {
    for (const command of ["docker", "podman"]) expect(container(command, ...args).found, command).toEqual([]);
  });
});
