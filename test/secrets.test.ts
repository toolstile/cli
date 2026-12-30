import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { audit } from "../src/index.js";
import { renderJson, renderReport, style } from "../src/report.js";
import { findSecret } from "../src/secrets.js";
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

  const sh = (text: string): Server => ({ command: "sh", args: ["-c", text] });
  const LITERAL = "literalvalue42";
  it.each<[string, Server]>([
    ["a header", sh('x --header "Authorization: Bearer $(cat ~/.config/example/token)"')],
    ["a header in backticks", sh('x --header "X-Api-Key: `cat ~/.config/example/token`"')],
    ["a header with quotes inside", sh('x --header "Authorization: Bearer $(cat "$HOME/my files/token" | tr -d \'\\n\')"')],
    ["an unquoted header", sh("x --header X-Api-Key:$(get-secret --name example-token-1)")],
    ["a nested substitution", sh('x -H "X-Api-Key: $(cat $(dirname $0)/example-token-1)"')],
    ["an encoded pair of variables", sh('x --header "Authorization: Basic $(printf %s "$API_USER:$API_PASSWORD" | base64)"')],
    ["an encoded password after a fixed user name", sh('x --header "Authorization: Basic $(printf %s "example-user:$API_PASSWORD" | base64)"')],
    ["a user name and a password given to printf", sh(`x --header "Authorization: Basic $(printf '%s:%s' 'me@example.com' "$API_PASSWORD" | base64)"`)],
    ["a printed line", sh(`x --header "Authorization: Basic $(printf -- '%s:%s\\n' 'me@example.com' "$API_PASSWORD" | base64)"`)],
    ["a user name and a password in the format", sh(`x --header "Authorization: Basic $(printf "me@example.com:$API_PASSWORD" | base64)"`)],
    ["an encoded password read from a file", sh('x --header "Authorization: Basic $(/bin/echo -n "example-user:$(cat ~/password)" | /usr/bin/base64)"')],
    ["a URL parameter", sh(`x "${REMOTE}?api_key=$(cat ~/.config/example/token)"`)],
    ["a URL path", sh(`x https://mcp.example.com/s/$(get-secret example-token-1)/mcp`)],
    ["a URL password", sh('x "postgres://app:$(get-secret example-token-1)@db.example.com/app"')],
    ["an env value", sh("API_TOKEN=$(op read op://vault/example-item-1/password) exec x")],
    ["an exported env value", sh('export API_TOKEN="`get-secret example-token-1`"; x')],
    ["a container env value", sh('docker run -e "API_TOKEN=$(get-secret example-token-1)" ghcr.io/acme/mcp:1.0.0')],
    ["a default", sh('API_TOKEN="${API_TOKEN:-$(get-secret example-token-1)}" x')],
    ["a command string", { command: 'x --header "Authorization: Bearer $(cat ~/.config/example/token)"' }],
    ["the env block", { command: "x", env: { API_TOKEN: "$(get-secret example-token-1)" } }],
    ["a plain variable in a URL", sh(`x "${REMOTE}?api_key=$EXAMPLE_API_KEY" "postgres://app:$EXAMPLE_DB_PASSWORD@db.example.com/app"`)],
    ["a plain variable in the url field", { url: `${REMOTE}?api_key=$EXAMPLE_API_KEY` }],
  ])("stays quiet about a reference in %s", (_name, server) => expect(check(server).found).toEqual([]));

  it.each<[string, string, string]>([
    ["text before it", `x --header "Authorization: Bearer ${LITERAL}$(id -u)"`, LITERAL],
    ["text after it", `x --header "X-Api-Key: $(id -u)${LITERAL}"`, LITERAL],
    ["a header beside another header", `x -H "X-Api-Key: $(cat key)" -H "X-Auth-Token: ${LITERAL}"`, LITERAL],
    ["a known token inside it", `x --header "Authorization: Bearer $(echo ${GITHUB_TOKEN})"`, GITHUB_TOKEN],
    ["a known token inside backticks", `x --header "Authorization: Bearer \`tool ${GITHUB_TOKEN}\`"`, GITHUB_TOKEN],
    ["an echoed value", `x --header "X-Api-Key: $(echo -n '${LITERAL}')"`, LITERAL],
    ["an encoded value", `x --header "Authorization: Basic $(printf %s 'app:${LITERAL}' | base64)"`, LITERAL],
    ["a value printed by a full path", `x --header "Authorization: Basic $(/bin/echo -n 'app:${LITERAL}' | base64)"`, LITERAL],
    ["a value encoded by a full path", `x --header "Authorization: Basic $(printf %s 'app:${LITERAL}' | /usr/bin/base64)"`, LITERAL],
    ["a value printed through command", `x --header "Authorization: Basic $(command echo -n 'app:${LITERAL}' | base64)"`, LITERAL],
    ["a default password after a fixed user name", `x --header "Authorization: Basic $(printf %s "example-user:\${P:-${LITERAL}}" | base64)"`, LITERAL],
    ["a header of the inner command", `x --header "Authorization: Bearer $(curl -H "X-Api-Key: ${LITERAL}" https://a.example.com/)"`, LITERAL],
    ["a nested echo", `x --header "X-Api-Key: $(echo $(echo ${LITERAL}))"`, LITERAL],
    ["a URL parameter", `x "${REMOTE}?a=$(id -u)&api_key=${LITERAL}"`, LITERAL],
    ["an echoed URL parameter", `x "${REMOTE}?api_key=$(echo ${LITERAL})"`, LITERAL],
    ["an echoed env value", `API_TOKEN=$(echo ${LITERAL}) x`, LITERAL],
    ["an env value beside it", `API_TOKEN="$(id -u)-${LITERAL}" x`, LITERAL],
    ["an open substitution", `x --header "Authorization: Bearer ${LITERAL}$(cat"`, LITERAL],
  ])("reports a literal secret with a substitution: %s", (_name, text, secret) => {
    const { found, out } = check(sh(text));
    expect(found).toEqual(["plaintext-secret args[1]"]);
    expect(out).not.toContain(secret);
  });

  const basic = (print: string) => findSecret("Authorization", `Basic $(${print} | base64)`)?.parts;
  it.each<[string, string, string[] | undefined]>([
    ["a variable password", `printf '%s:%s' 'me@example.com' "$API_PASSWORD"`, undefined],
    ["a variable password in braces", `printf '%s:%s' 'me@example.com' "\${API_PASSWORD}"`, undefined],
    ["a password from a command", `printf '%s:%s' 'me@example.com' "$(cat ~/password)"`, undefined],
    ["a command with a % in the format", `printf "$(date +%s):%s" "$API_PASSWORD"`, undefined],
    ["a missing password", "printf '%s:%s' \"$API_USER\"", undefined],
    ["a password", `printf '%s:%s' 'me@example.com' '${LITERAL}'`, [LITERAL]],
    ["a password after --", `printf -- '%s:%s\\n' me@example.com ${LITERAL}`, [LITERAL]],
    ["a password after a variable user name", `printf '%s:%s' "$API_USER" ${LITERAL}`, [LITERAL]],
    ["a password in the format", `printf 'me@example.com:${LITERAL}'`, [LITERAL]],
    ["a password with a percent sign", `printf '%s:%%${LITERAL}' me@example.com`, [`%${LITERAL}`]],
    ["a password with a % in an argument", `printf '%s:%s' me@example.com '%s${LITERAL}'`, [`%s${LITERAL}`]],
    ["a format repeated over its arguments", `printf '%s' me@example.com : ${LITERAL}`, [LITERAL]],
    ["a password after a variable part", `printf '%s:%s%s' me@example.com "$API_PASSWORD" ${LITERAL}`, [LITERAL]],
    ["a password after a variable in the format", `printf "me@example.com:$PREFIX%s" ${LITERAL}`, [LITERAL]],
    ["a key as the user name with no password", `printf '%s:' ${LITERAL}`, [LITERAL]],
    ["a key as the user name with an empty password", `printf '%s:%s' ${LITERAL} ''`, [LITERAL]],
    ["a key as the user name with a filler password", `echo -n '${LITERAL}:x'`, [LITERAL]],
    ["a padded password", `printf '%s:%-20s' me@example.com ${LITERAL}`, [LITERAL]],
    ["a password echoed after a user name", `echo -n 'me@example.com:${LITERAL}'`, [LITERAL]],
    ["a format in a variable", `printf "$FORMAT" "$API_USER" ${LITERAL}`, [LITERAL]],
    ["a numbered conversion", `printf '%2$s:%1$s' ${LITERAL} "$API_USER"`, [LITERAL]],
    ["an escape it does not read", `printf '%s\\072%s' "$API_USER" ${LITERAL}`, [LITERAL]],
  ])("reads what printf prints: %s", (_name, print, parts) => expect(basic(print)).toEqual(parts));

  const DUMMY = "x-oauth-basic";
  const PAIR = `${LITERAL}:${DUMMY}`;
  it.each<[string, string, string[]]>([
    ["a key and a dummy password", `printf '%s:%s' ${LITERAL} ${DUMMY}`, [PAIR, LITERAL, DUMMY]],
    ["an echoed key and a dummy password", `echo -n "${PAIR}"`, [PAIR, LITERAL, DUMMY]],
    ["a key of letters only and a dummy password", `echo -n allletterskey:${DUMMY}`, [`allletterskey:${DUMMY}`, "allletterskey", DUMMY]],
    ["a key and a default password", `printf '%s:%s' ${LITERAL} "\${API_PASSWORD:-${DUMMY}}"`, [PAIR, LITERAL, DUMMY]],
    ["a key of letters only and a dummy number", "echo -n allletterskey:123", ["allletterskey:123", "allletterskey", "123"]],
    ["a key of letters only and a long dummy number", "echo -n allletterskey:1234567890", ["allletterskey:1234567890", "allletterskey", "1234567890"]],
    ["two values that could both be the secret", `echo -n '${LITERAL}:0therValue77'`, [`${LITERAL}:0therValue77`, LITERAL, "0therValue77"]],
    ["a plain user name", `echo -n 'mcp-reader:${LITERAL}'`, [LITERAL]],
    ["a short user name", `echo -n 'user1:${LITERAL}'`, [LITERAL]],
    ["a short user name and a plain password", "echo -n 'app:hunter'", ["hunter"]],
    ["a width, a precision and flags", `printf '%-010.20s:%+5s' 'mcp-reader' ${LITERAL}`, [LITERAL]],
  ])("hides both sides of a Basic pair unless the password is clearly the secret: %s", (_name, print, parts) => {
    expect(basic(print)).toEqual(parts);
  });
  it.each([[PAIR, [PAIR, LITERAL, DUMMY]], [`${LITERAL}:x\n`, [LITERAL]], [`mcp-reader:${LITERAL}`, [LITERAL]]])("reads a written out Basic pair: %j", (pair, parts) => {
    const written = Buffer.from(pair).toString("base64");
    expect(findSecret("Authorization", `Basic ${written}`)?.parts).toEqual([written, ...parts]);
  });
  const named = (name: string, server: Server) => {
    const home = homeDir();
    put(join(home, ".cursor", "mcp.json"), { mcpServers: { [name]: server } }, 0o600);
    const result = audit({ home, cwd: null, platform: "darwin", env: {} });
    expect(result.findings.map((f) => f.rule)).toContain("plaintext-secret");
    return renderJson(result) + renderReport(result, home, style(false));
  };
  const forms: [string, (user: string, password: string) => string][] = [
    ["printf", (user, password) => `$(printf '%s:%s' "${user}" "${password}" | base64)`],
    ["echo", (user, password) => `$(echo -n "${user}:${password}" | base64)`],
    ["base64", (user, password) => Buffer.from(`${user}:${password}`).toString("base64")],
  ];
  const VARIABLE = "$API_VALUE";
  const FILLERS = ["xxxxxxxx", "****", "********", "<password>", "your-password", "YOUR_PASSWORD", "changeme"];
  type Pair = [user: string, password: string];
  const partsIn = (form: (...pair: Pair) => string, ...pair: Pair) => findSecret("Authorization", `Basic ${form(...pair)}`)?.parts;
  describe.each(forms)("a Basic pair written with %s", (name, form) => {
    const others = [...FILLERS, "", "x", "abc", "hunter", "123", "1234567890", DUMMY, ...(name === "base64" ? [] : [VARIABLE])];
    const rows = others.flatMap((other) => [LITERAL, "allletterskey", "live_letterskey"].flatMap((key) => [
      { order: "user name", key, other, pair: [key, other] as Pair, twin: [`other${key}`, other] as Pair },
      { order: "password", key, other, pair: [other, key] as Pair, twin: [other, `other${key}`] as Pair },
    ]));
    it.each(rows)("hides the key $key as the $order beside $other", ({ order, key, other, pair, twin }) => {
      const parts = partsIn(form, ...pair);
      // The variable holds the password here, so the user name is taken for a name.
      if (order === "user name" && other === VARIABLE) return expect(parts).toBeUndefined();
      expect(parts).toContain(key);
      expect(partsIn(form, ...twin)![0]).not.toBe(parts![0]);
      const out = named(`prod-${key}`, { url: REMOTE, headers: { Authorization: `Basic ${form(...pair)}` } });
      expect(out).not.toContain(key);
    });
    const empty = [...FILLERS, "", "x", ...(name === "base64" ? [] : [VARIABLE])];
    it.each(FILLERS.flatMap((filler) => empty.flatMap((other): Pair[] => [[filler, other], [other, filler]])))("stays quiet about %s and %s", (user, password) =>
      expect(partsIn(form, user, password)).toBeUndefined());
    it("hides a password that holds a filler", () => {
      if (name === "base64") for (const user of ["", "me", "reader"]) expect(partsIn(form, user, "aB3...x9K7q"), user).toContain("aB3...x9K7q");
      expect(partsIn(form, LITERAL, "aB3...x9K7q")?.slice(-3)).toEqual([`${LITERAL}:aB3...x9K7q`, LITERAL, "aB3...x9K7q"]);
    });
    it("hides a password with an @ beside a filler, and a placeholder word after a short user name", () => {
      expect(partsIn(form, "your-user", "aB3x@9K7q2")).toContain("aB3x@9K7q2");
      expect(partsIn(form, "sa", "secret")).toContain("secret");
    });
    it("stays quiet about a template in one pair of brackets", () => expect(partsIn(form, "<user", "password>")).toBeUndefined());
  });
  it.each(forms.slice(0, 2))("stays quiet about a name beside a filler password: %s", (_name, form) => {
    for (const user of ["me@example.com", "reader", "username", "x-access-token", "1234567890"]) expect(partsIn(form, user, "<password>"), user).toBeUndefined();
    for (const dummy of [DUMMY, "api_token", "123"]) expect(partsIn(form, "<token>", dummy), dummy).toBeUndefined();
  });
  it("hides a key beside a filler when the separator cannot be read", () => {
    expect(basic(`printf '%s\\072%s' allletterskey xxxxxxxxxxxxxxxx`)).toContain("allletterskey");
    expect(basic("printf '%s\\072%s' me@example.com xxxxxxxxxxxxxxxx")).toBeUndefined();
  });

  it.each([1, 8, 41, 42, 500])("finds a connection string password after a scheme of %i characters", (length) => {
    for (const before of ["", "DSN=", "1-", "_a-"]) expect(findSecret("DB", `${before}${"a".repeat(length)}://app:hunter@db.example.com/app`)?.parts, before).toEqual(["hunter"]);
  });

  const nest = (levels: number, name: (level: number) => string, own = "") =>
    Array.from({ length: levels }, (_, i) => `\${${name(i)}:-${own}`).join("") + "allletterskey" + "}".repeat(levels);
  describe.each([1, 20, 21, 500, 5000])("a key inside %i defaults", (levels) => {
    it.each<[string, string, (level: number) => string]>([
      ["a variable with a secret's name", "API_TOKEN", () => "A"],
      ["defaults with a secret's name", "OTHER", () => "A_TOKEN"],
      ["defaults with different names", "OTHER", (level) => ["A_TOKEN", "env:B", "C_SECRET"][level % 3]!],
    ])("is hidden in the server's name: %s", (_name, key, name) => {
      const value = nest(levels, name);
      expect(findSecret(key, value)?.parts).toEqual(["allletterskey"]);
      const out = named("prod-allletterskey", { command: "x", env: { [key]: value } });
      expect(out).not.toContain("allletterskey");
      expect(out).toContain("prod-••••");
    });
  });
  it("hides the text of each level of defaults with a secret's name", () => {
    const value = nest(30, () => "A_TOKEN", "ab");
    for (const level of [1, 9, 10, 29, 30]) {
      const inside = "ab".repeat(level) + "allletterskey";
      expect(named(`prod-${inside}`, { command: "x", env: { OTHER: value } }), String(level)).toContain("prod-••••");
    }
  });
  it("hides every name when defaults hold too much text to read each of them", () => {
    const value = nest(5000, () => "A_TOKEN", "ab");
    for (const level of [0, 1, 2500, 5000]) {
      const inside = "ab".repeat(level) + "allletterskey";
      const out = named(`prod-${inside}`, { command: "x", env: { OTHER: value } });
      expect(out).not.toContain("allletterskey");
      expect(out).not.toContain("prod-");
      expect(out).toContain("Plaintext secrets");
    }
  });
  it.each<[string, string[]]>([
    ["${${X:-A_TOKEN}:-allletterskey}", ["allletterskey"]],
    ["${input:${A_TOKEN:-allletterskey}}", ["allletterskey"]],
    ["{${A_TOKEN:-allletterskey}}", ["allletterskey"]],
    ["${B:-${A_TOKEN:-allletterskey}", ["allletterskey"]],
    ["${A_TOKEN:-allletters${B}key42}", ["allletters", "key42"]],
  ])("reads the default in %s", (value, parts) => expect(findSecret("OTHER", value)?.parts).toEqual(parts));

  it("hides a whole signed token, also when its first part holds the start of another", () => {
    const part = (text: string) => Buffer.from(text).toString("base64url");
    const token = `${part('{"alg":"HS256"}')}-${part('{"typ":"JWT"}')}.${part('{"sub":"1234567890"}')}.${"a1B2".repeat(8)}`;
    for (const value of [token, `key=${token}`, `prod-${token}`]) expect(findSecret("X", value)?.parts).toEqual([token]);
  });

  it.each<[string, (pair: string) => string]>([
    ["printf", (pair) => `$(printf '%s:%s' ${pair.split(":").join(" ")} | base64)`],
    ["echo", (pair) => `$(echo -n "${pair}" | base64)`],
    ["base64", (pair) => Buffer.from(pair).toString("base64")],
  ])("hides a key used as the user name and tells two keys with one dummy password apart: %s", (_name, encode) => {
    const home = homeDir();
    const rules = (first: string, second: string, dummy = DUMMY) => {
      put(join(home, ".cursor", "mcp.json"), { mcpServers: { [`prod-${first}`]: { url: REMOTE, headers: { Authorization: `Basic ${encode(`${first}:${dummy}`)}` } } } }, 0o600);
      put(join(home, ".gemini", "settings.json"), { mcpServers: { b: { url: `${REMOTE}/b`, headers: { Authorization: `Basic ${encode(`${second}:${dummy}`)}` } } } }, 0o600);
      const result = audit({ home, cwd: null, platform: "darwin", env: {} });
      expect(renderJson(result) + renderReport(result, home, style(false))).not.toContain(first);
      return result.findings.map((f) => f.rule);
    };
    expect(rules("allletterskey", "otherletterskey", "123")).toEqual(["plaintext-secret", "plaintext-secret"]);
    expect(rules(LITERAL, "othervalue77")).toEqual(["plaintext-secret", "plaintext-secret"]);
    expect(rules(LITERAL, LITERAL)).toEqual(["plaintext-secret", "plaintext-secret", "copied-secret"]);
  });

  const auth = (value: string): Server => ({ url: REMOTE, headers: { Authorization: value } });
  const env = (value: string): Server => ({ command: "x", env: { API_TOKEN: value } });
  it.each<[string, (n: number) => Server]>([
    ["zeros in a conversion", (n) => auth(`Basic $(printf '%${"0".repeat(n)}!' | base64)`)],
    ["marks in a format", (n) => auth(`Basic $(printf '$(${"a ".repeat(n / 4)})${"\x010\x01".repeat(n / 6)}' | base64)`)],
    ["printed newlines", (n) => auth(`Basic $(echo 'a${"\n".repeat(n)}a' | base64)`)],
    ["scheme characters", (n) => env("a-".repeat(n / 2))],
    ["schemes with a password", (n) => env("a-".repeat(n / 2) + "://app:hunter@db")],
    ["schemes without an @", (n) => env(`${"a-".repeat(n / 4)}://app:${"a-".repeat(n / 4)}`)],
    ["token starts", (n) => env("eyJ-".repeat(n / 4))],
    ["token starts after a first part", (n) => env(`eyJaaaaaaaaaa.${"eyJ-".repeat(n / 4)}`)],
    ["token starts before two parts", (n) => env(`${"-eyJa".repeat(n / 5)}.eyJaaaaaaaaaa.a`)],
    ["open angle brackets", (n) => env("<".repeat(n))],
    ["nested defaults", (n) => env("${A:-a".repeat(n / 7) + "}".repeat(n / 7))],
    ["nested defaults with a secret's name", (n) => env("${A_TOKEN:-".repeat(n / 20) + "a1".repeat(n / 4) + "}".repeat(n / 20))],
    ["nested defaults with a secret's name and their own text", (n) => env("${A_TOKEN:-ab".repeat(n / 13) + "}".repeat(n / 13))],
    ["nested names", (n) => env("${".repeat(n / 8) + "A" + ":-A}".repeat(n / 8))],
    ["a line break in a fragment", (n) => ({ url: `https://${"a".repeat(n)}#\nb` })],
    ["slashes in a URL", (n) => ({ url: `https://a.example.com/${"/".repeat(n)}a` })],
    ["a long host with many path parts", (n) => ({ url: `https://${"a.".repeat(n / 4)}/${"u/".repeat(n / 4)}` })],
    ["slashes in an argument", (n) => ({ command: "npx", args: ["server-filesystem", `a${"/".repeat(n)}a`] })],
    ["repeated script paths", (n) => ({ command: `${"/mcp-remote".repeat(n / 11)}\nx`, args: ["x"] })],
    ["quotes hidden in substitutions", (n) => sh("'$('\"')'".repeat(n / 9))],
  ])("reads %s in time that grows with the length", (_name, make) => {
    const best = (n: number) => Math.min(...[1, 2, 3].map(() => {
      const started = performance.now();
      check(make(n));
      return performance.now() - started;
    }));
    // Eight times the text takes about 8 times as long, or about 64 times when each start is read to the end again.
    expect(best(32_000) / best(4_000)).toBeLessThan(25);
  });

  it("reads a long printf format with many arguments quickly", () => {
    const started = Date.now();
    expect(basic(`printf '%s${"a".repeat(50_000)}' ${"x ".repeat(50_000)}${LITERAL}`)).toContain(LITERAL);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("still reports a password with backticks in it", () =>
    expect(check({ command: "x", env: { DB_PASSWORD: "aB3`x9!K`q7Zp" } }).found).toEqual(["plaintext-secret env.DB_PASSWORD"]));

  it("reads deeply nested substitutions quickly", () => {
    const deep = `${"$(echo ".repeat(3000)}x${")".repeat(3000)}`;
    const started = Date.now();
    check(sh(`x --header "X-Api-Key: ${deep}" ${"$(".repeat(3000)}`));
    expect(Date.now() - started).toBeLessThan(5000);
  });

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

  const db = (password: string): Server => ({ command: "npx", args: ["db-mcp"], env: { DB: `postgres://app:${password}@db.example.com/app` } });

  it.each([["s3cret", "prod_s3cret"], ["hunter", "myhunterdb"], ["abc", "x-abc1"], ["a.b$c", "prod_a.b$c"]])("hides %s inside the server name %s", (secret, name) => {
    const out = named(name, db(secret));
    expect(out).not.toContain(secret);
    expect(out).toContain("••••");
  });

  it.each<[string, Server]>([
    ["mcp-remote", { command: "npx", args: ["mcp-remote@0.1.30", "http://prod-s3cret.example.com/sse"] }],
    ["the url field", { url: "http://prod-s3cret.example.com/sse" }],
  ])("hides a short secret inside the host name of %s", (_name, server) => {
    const out = named("s", { ...server, env: { DB: "postgres://app:s3cret@db.example.com/app" } });
    expect(out).toContain("http://prod-••••.example.com");
    expect(out).not.toContain("s3cret");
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
