import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import { stringify as stringifyToml } from "smol-toml";
import { withoutTomlTable } from "./agents.js";
import { broadRoots, containerRisks, groupBy, insecureRemote, isPinned, maskerFor, packageOf, posixQuote, type Secret, secretsOf, serverLabel, SEVERITY_ORDER, shellPath, words } from "./checks.js";
import { atomicWrite, fileText, isEditable, updateText, utf8Text, writeText } from "./file-lock.js";
import { audit, auditDiscovery } from "./index.js";
import { canonical, isObject, jsonIndent } from "./json.js";
import { parseConfig } from "./parse.js";
import { checklist, type PromptInput, type PromptOutput } from "./prompt.js";
import { layout, listNames, plural, type Style, tildify } from "./report.js";
import { hasReference, MASK } from "./secrets.js";
import { argKeys, CLIENT_NAMES, discover, type Discovery, pointerJoin, type ScanOptions } from "./sources.js";
import { stateDir } from "./state.js";
import type { ClientId, ServerEntry, Severity } from "./types.js";

type Key = string | number;

type Op =
  | { type: "set"; file: string; path: Key[]; value: unknown; was?: unknown }
  | { type: "remove"; file: string; path: Key[]; was?: unknown }
  | { type: "remove-item"; file: string; path: Key[]; value: string }
  | { type: "chmod"; file: string; mode: number };

interface Fix {
  rule: string;
  severity: Severity;
  label: string;
  file: string;
  changes: Change[];
  checked: boolean;
  ops: Op[];
  secrets: { name: string; value: string }[];
}

interface Change {
  where: string;
  from: string;
  to: string;
}

interface ManualFix {
  severity: Severity;
  subject: string;
  reason: string;
}

interface Plan {
  fixes: Fix[];
  manual: ManualFix[];
  secretsFile: string;
  profile: { path: string; line: string } | null;
  lookedUp: number;
  older: OlderExport[];
}

/** A secret an earlier --fix saved under a name without the prefix. */
interface OlderExport {
  name: string;
  rename: string;
  usedBy: string[];
  passedBy: string[];
}

interface PlanOptions extends ScanOptions {
  fetch?: typeof fetch;
}

const DOLLAR = (n: string) => `\${${n}}`;
const ENV_REF = (n: string) => `\${env:${n}}`;
const REFERENCE: Partial<Record<ClientId, (name: string) => string>> = {
  "claude-code": DOLLAR, gemini: DOLLAR, grok: DOLLAR, kiro: DOLLAR,
  opencode: (n) => `{env:${n}}`,
  cursor: ENV_REF, windsurf: ENV_REF, vscode: ENV_REF,
};

/** Starts every name --fix exports, so no other tool picks a server's secret up as its own setting. */
const PREFIX = "TOOLSTILE_MCP_";
const envName = (server: string, key: string) =>
  PREFIX + ([server, key].map((part) => part.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")).filter(Boolean).join("_") || "SECRET");

const secretsPath = (opts: { home: string; env: Record<string, string | undefined>; platform: NodeJS.Platform }) =>
  join(stateDir(opts), "secrets.env");

function parseSecrets(text: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:'(.*)'|"(.*)"|(.*))$/.exec(line);
    if (m) out.set(m[1]!, m[2]?.replace(/'\\''/g, "'") ?? m[3] ?? m[4]!);
  }
  return out;
}

function profileFor(opts: PlanOptions, secretsFile: string): Plan["profile"] {
  if (opts.platform === "win32") return null;
  const shell = basename(opts.env.SHELL ?? "");
  const file = shellPath(secretsFile, opts.home);
  if (shell === "fish") {
    const config = opts.env.XDG_CONFIG_HOME ?? join(opts.home, ".config");
    return { path: join(config, "fish", "conf.d", "toolstile.fish"), line: `test -f ${file}; and source ${file}` };
  }
  const path = shell === "zsh"
    ? join(opts.env.ZDOTDIR ?? opts.home, ".zshrc")
    : shell === "bash"
      ? join(opts.home, opts.platform === "darwin" ? ".bash_profile" : ".bashrc")
      : join(opts.home, ".profile");
  return { path, line: `[ -f ${file} ] && . ${file}  # MCP server secrets, added by toolstile audit --fix` };
}

class Names {
  private readonly taken = new Map<string, string>();
  private readonly byValue = new Map<string, string>();

  constructor(stored: Map<string, string>, private readonly env: Record<string, string | undefined>) {
    for (const [name, value] of stored) this.claim(name, value);
  }

  private claim(name: string, value: string) {
    this.taken.set(name, value);
    if (name.startsWith(PREFIX) && !this.byValue.has(value)) this.byValue.set(value, name);
  }

  private fits(name: string, value: string) {
    const held = this.taken.get(name) ?? this.env[name];
    return held === undefined || held === value;
  }

  /** One name per value, so a secret shared by several clients is saved once. */
  pick(server: string, key: string, value: string): string {
    const known = this.byValue.get(value);
    if (known) return known;
    const first = envName(server, key);
    let name = first;
    for (let n = 2; !this.fits(name, value); n++) name = `${first}_${n}`;
    this.claim(name, value);
    return name;
  }
}

interface SecretMove {
  ops: Op[];
  change: Change;
  secret: { name: string; value: string };
}

function moveSecret(sec: Secret, names: Names, server: string): SecretMove | string {
  const s = sec.server;
  const [where, key] = sec.keys;
  const at = (...keys: Key[]): Key[] => [...s.path, ...keys];
  const pointer = sec.location.pointer;
  const scheme = /^(Bearer|token)\s+(\S+)$/i.exec(sec.value.trim());
  if (/[\r\n]/.test(sec.value)) return "it spans several lines, so it cannot go in the secrets file";
  if (hasReference(sec.value)) return "it sits next to or inside a variable reference. Take it out of the config and set the variable instead";
  const inPlace = "it is part of a command, an argument or a URL. Pass it in env or a header if the server allows that, or use its OAuth sign-in";

  if (s.client === "codex") {
    if (where === "env" && key)
      return `Codex passes a variable on only under its own name, and other tools may read ${key}. Start the server through a script that sets ${key} from ${envName(server, key)}, and list that name in env_vars`;
    const bearer = (where === "http_headers" && /^authorization$/i.test(key ?? "") && scheme?.[1]?.toLowerCase() === "bearer") || where === "bearer_token";
    if (bearer || (where === "http_headers" && key)) {
      const raw = bearer ? (where === "bearer_token" ? sec.value.trim() : scheme![2]!) : sec.value;
      const name = names.pick(server, bearer ? "TOKEN" : key!, raw);
      return {
        ops: [
          { type: "remove", file: s.file, path: at(...sec.keys), was: sec.value },
          { type: "set", file: s.file, path: bearer ? at("bearer_token_env_var") : at("env_http_headers", key!), value: name },
        ],
        change: {
          where: pointer,
          from: `"${bearer && scheme ? "Bearer " : ""}${MASK}"`,
          to: bearer ? `removed; bearer_token_env_var = "${name}"` : `removed; env_http_headers.${key} = "${name}"`,
        },
        secret: { name, value: raw },
      };
    }
    return inPlace;
  }

  const ref = REFERENCE[s.client];
  if (!ref) {
    if (s.client === "devin") return "--fix does not move Devin Desktop secrets yet; replace the value with an ${env:NAME} reference by hand";
    const why = s.client === "antigravity"
      ? "Antigravity documents no environment variable references in its config"
      : `${CLIENT_NAMES[s.client]} does not read environment variables in its config`;
    return `${why}. Start the server through a script that sets the secret, or use its OAuth sign-in`;
  }
  if ((where === s.envKey || where === "headers") && key) {
    const [prefix, value, suffix] = where === "headers" && scheme ? [`${scheme[1]} `, scheme[2]!, "TOKEN"] : ["", sec.value, key];
    const name = names.pick(server, suffix, value);
    return {
      ops: [{ type: "set", file: s.file, path: at(where, key), value: `${prefix}${ref(name)}`, was: sec.value }],
      change: { where: pointer, from: `"${prefix}${MASK}"`, to: `"${prefix}${ref(name)}"` },
      secret: { name, value },
    };
  }
  return inPlace;
}

/** Finds saved secrets without the prefix and the scanned servers that still read each one. */
function olderExports(d: Discovery, saved: Map<string, string>, names: Names, hide: (text: string) => string): OlderExport[] {
  const leaves = (value: unknown, path: Key[]): { path: Key[]; text: string }[] =>
    typeof value === "string" ? [{ path, text: value }]
      : typeof value === "object" && value !== null ? Object.entries(value).flatMap(([k, v]) => leaves(v, [...path, k])) : [];
  const servers = d.servers.map((server) => {
    const data = d.files.find((f) => f.path === server.file)?.data;
    return { server, texts: leaves(server.path.reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), data), []) };
  });
  return [...saved].filter(([name]) => !name.startsWith(PREFIX)).map(([name, value]) => {
    const reference = new RegExp(`\\$\\{(?:env:)?${name}(?::[-=]|\\})|\\{env:${name}\\}|\\$${name}(?!\\w)`);
    const users: ServerEntry[] = [];
    const passing: ServerEntry[] = [];
    for (const { server, texts } of servers) {
      const named = texts.filter((t) => t.text === name).map((t) => t.path[0]);
      if (named.includes("env_vars") || (named.includes(server.argsKey) && !(name in server.env))) passing.push(server);
      else if (named.some((key) => key === "bearer_token_env_var" || key === "env_http_headers") || texts.some((t) => reference.test(t.text))) users.push(server);
    }
    const owner = hide((users[0] ?? passing[0])?.name ?? "");
    const own = `${envName(owner, "").slice(PREFIX.length)}_`;
    return {
      name,
      rename: names.pick(owner, name.startsWith(own) ? name.slice(own.length) : name, value),
      usedBy: [...new Set(users.map((s) => hide(serverLabel(s))))],
      passedBy: [...new Set(passing.map((s) => hide(serverLabel(s))))],
    };
  });
}

async function currentVersion(fetcher: typeof fetch, registry: "npm" | "pypi", name: string, tag: string): Promise<string | null> {
  const url = registry === "npm"
    ? `https://registry.npmjs.org/${name.replace("/", "%2F")}/${encodeURIComponent(tag)}`
    : `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
  try {
    const res = await fetcher(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown; info?: { version?: unknown } };
    const version = registry === "npm" ? body.version : body.info?.version;
    return typeof version === "string" && /^[\w.+-]+$/.test(version) ? version : null;
  } catch { return null; }
}

async function pinPackage(s: ServerEntry, fetcher: typeof fetch): Promise<Fix | string | null> {
  const pkg = packageOf(s);
  if (!pkg || isPinned(pkg)) return null;
  if (secretsOf(s).some((sec) => sec.location.pointer === argKeys(s, pkg.argIndex).reduce(pointerJoin, s.pointer)))
    return "pin it by hand";
  const w = words(s).list;
  const launcher = basename(w[0] ?? "").replace(/\.(cmd|exe)$/i, "").toLowerCase();
  if (pkg.registry === "docker") return "pin an image digest or an exact tag by hand";
  if (pkg.argIndex < 0 || s.args[pkg.argIndex] !== w[pkg.wordIndex]) return "the package is inside a single command string";
  if (pkg.registry === "pypi" && (launcher === "pipx" || /[[\]]/.test(pkg.name))) return "pin it by hand";
  const tag = pkg.version ?? "latest";
  if (pkg.registry === "pypi" ? pkg.version !== null : /[\^~*xX><| ]/.test(tag)) return `${pkg.name}@${tag} is a range; pick the version by hand`;
  const version = await currentVersion(fetcher, pkg.registry, pkg.name, tag);
  if (!version) return `could not look up the current version of ${pkg.name}`;
  const spec = pkg.registry === "pypi" && w[pkg.wordIndex - 1] === "--from" ? `${pkg.name}==${version}` : `${pkg.name}@${version}`;
  const before = s.args[pkg.argIndex]!;
  const keys = argKeys(s, pkg.argIndex);
  return {
    rule: "unpinned-package",
    severity: "medium",
    label: `${serverLabel(s)}: pin ${pkg.name} to ${version}`,
    file: s.file,
    changes: [{ where: keys.reduce(pointerJoin, s.pointer), from: `"${before}"`, to: `"${spec}"` }],
    checked: true,
    ops: [{ type: "set", file: s.file, path: [...s.path, keys[0]!, Number(keys[1])], value: spec, was: before }],
    secrets: [],
  };
}

export async function planFixes(opts: PlanOptions, discovery?: Discovery): Promise<Plan> {
  const d = discovery ?? discover(opts);
  const fixes: Fix[] = [];
  const manual: ManualFix[] = [];
  const secretsFile = secretsPath(opts);
  const profile = profileFor(opts, secretsFile);
  const saved = parseSecrets(fileText(secretsFile));
  const fish = profile?.path.endsWith(".fish") ?? false;
  const names = new Names(saved, opts.env);
  const secretFiles = new Set<string>();
  const hide = maskerFor(d);

  for (const s of d.servers) {
    const secrets = secretsOf(s);
    if (secrets.length) {
      secretFiles.add(s.file);
      if (!profile) manual.push({ severity: "high", subject: serverLabel(s), reason: "move its secrets into environment variables by hand, under names no other tool reads" });
      else {
        const moves: SecretMove[] = [];
        for (const sec of secrets) {
          let move = moveSecret(sec, names, hide(s.name));
          if (typeof move !== "string" && fish && move.secret.value.includes("\\")) move = "it contains a backslash, which fish would read differently";
          if (typeof move === "string") manual.push({ severity: "high", subject: `${serverLabel(s)} ${sec.location.pointer}`, reason: move });
          else moves.push(move);
        }
        if (moves.length) {
          const vars = [...new Set(moves.map((m) => m.secret.name))];
          fixes.push({
            rule: "plaintext-secret",
            severity: "high",
            label: `${serverLabel(s)}: move ${moves.length === 1 ? "secret" : `${moves.length} secrets`} to ${vars.map((v) => `$${v}`).join(", ")}`,
            file: s.file,
            changes: moves.map((m) => m.change),
            checked: true,
            ops: moves.flatMap((m) => m.ops),
            secrets: moves.map((m) => m.secret).filter((x) => saved.get(x.name) !== x.value),
          });
        }
      }
    }
    if (insecureRemote(s))
      manual.push({ severity: "high", subject: `${serverLabel(s)} uses http://`, reason: "switch to https:// if the server offers it" });
    const risks = containerRisks(s);
    if (risks.length)
      manual.push({ severity: "high", subject: `${serverLabel(s)} runs with ${risks.join(", ")}`, reason: `remove ${risks.length === 1 ? "it" : "them"} unless the server truly needs ${risks.length === 1 ? "it" : "them"}` });
    const roots = broadRoots(s, opts.home);
    if (roots.length)
      manual.push({ severity: "medium", subject: `${serverLabel(s)} can read everything in ${roots.join(", ")}`, reason: "allow only the project folders the agent needs" });
    if (s.autoApproved.length)
      manual.push({ severity: "low", subject: `${serverLabel(s)} auto-approves ${s.autoApproved.length} tools`, reason: "keep only read-only tools on its list" });
  }

  for (const f of d.files) {
    if (f.mode === undefined || !f.exposure || !secretFiles.has(f.path)) continue;
    fixes.push({
      rule: "readable-config",
      severity: "medium",
      label: `${tildify(f.path, opts.home)}: readable only by you`,
      file: f.path,
      changes: [{ where: "(file permissions)", from: f.mode.toString(8).padStart(3, "0"), to: "600" }],
      checked: true,
      ops: [{ type: "chmod", file: f.path, mode: 0o600 }],
      secrets: [],
    });
  }

  const pins = await Promise.all(d.servers.map((s) => pinPackage(s, opts.fetch ?? fetch)));
  let lookedUp = 0;
  pins.forEach((pin, i) => {
    if (pin === null) return;
    if (typeof pin === "string") manual.push({ severity: "medium", subject: `${serverLabel(d.servers[i]!)} unpinned package`, reason: pin });
    else { lookedUp++; fixes.push(pin); }
  });

  for (const a of d.approvals) {
    const enableAll = a.location.pointer === "enableAllProjectMcpServers";
    fixes.push({
      rule: "auto-approved-tools",
      severity: "medium",
      label: enableAll ? `${CLIENT_NAMES[a.client]}: ask before using a project's MCP servers` : `${CLIENT_NAMES[a.client]}: ask before ${a.subject} tools run`,
      file: a.location.file,
      changes: [enableAll ? { where: "enableAllProjectMcpServers", from: "true", to: "removed" } : { where: a.location.pointer, from: `"${a.subject}"`, to: "removed" }],
      checked: false,
      ops: [enableAll ? { type: "remove", file: a.location.file, path: ["enableAllProjectMcpServers"], was: true } : { type: "remove-item", file: a.location.file, path: ["permissions", "allow"], value: a.subject }],
      secrets: [],
    });
  }

  fixes.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  manual.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  for (const fix of fixes) {
    fix.label = hide(fix.label);
    fix.changes = fix.changes.map((c) => ({ where: hide(c.where), from: hide(c.from), to: hide(c.to) }));
  }
  for (const m of manual) [m.subject, m.reason] = [hide(m.subject), hide(m.reason)];
  return { fixes, manual, secretsFile, profile, lookedUp, older: olderExports(d, saved, names, hide) };
}

function parentOf(data: unknown, path: Key[], create: boolean): Record<Key, unknown> | null {
  let node = data as Record<Key, unknown>;
  for (const key of path.slice(0, -1)) {
    if (node[key] === undefined && create) node[key] = {};
    if (typeof node[key] !== "object" || node[key] === null) return null;
    node = node[key] as Record<Key, unknown>;
  }
  return node;
}

function applyToData(data: unknown, op: Exclude<Op, { type: "chmod" }>) {
  const last = op.path[op.path.length - 1]!;
  const parent = parentOf(data, op.path, op.type === "set");
  if (!parent) return;
  if (op.type === "set") parent[last] = op.value;
  else if (op.type === "remove") delete parent[last];
  else if (Array.isArray(parent[last])) parent[last] = (parent[last] as unknown[]).filter((x) => x !== op.value);
}

function editedText(file: string, text: string, ops: Exclude<Op, { type: "chmod" }>[]): string {
  const bom = text.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
  let body = bom ? text.slice(1) : text;
  const expected = parseConfig(file, body);
  const valueAt = (root: unknown, path: Key[]) => path.reduce<unknown>((node, key) => (node as Record<Key, unknown> | undefined)?.[key], root);
  for (const op of ops)
    if ((op.type === "set" || op.type === "remove") && "was" in op && op.was !== undefined && valueAt(expected, op.path) !== op.was)
      throw new Error("the file changed after the changes were listed; run --fix again");
  for (const op of ops) applyToData(expected, op);

  if (file.endsWith(".toml")) {
    const servers = (expected as { mcp_servers?: Record<string, unknown> }).mcp_servers ?? {};
    for (const name of new Set(ops.map((op) => String(op.path[1])))) {
      const server = servers[name] as Record<string, unknown>;
      for (const [key, value] of Object.entries(server))
        if (isObject(value) && !(value instanceof Date) && !Object.keys(value).length)
          delete server[key];
      body = withoutTomlTable(body, name, stringifyToml({ mcp_servers: { [name]: server } }));
    }
  } else {
    const indent = jsonIndent(body);
    const formattingOptions = { insertSpaces: !indent.includes("\t"), tabSize: indent.includes("\t") ? 1 : indent.length };
    for (const op of ops) {
      let path = op.path;
      const value: unknown = op.type === "set" ? op.value : undefined;
      if (op.type === "remove-item") {
        const index = ((valueAt(parseConfig(file, body), path) ?? []) as unknown[]).indexOf(op.value);
        if (index === -1) continue;
        path = [...path, index];
      }
      body = applyEdits(body, modify(body, path, value, { formattingOptions }));
    }
  }
  let actual: unknown;
  try { actual = parseConfig(file, body); } catch {}
  if (canonical(actual) !== canonical(expected)) throw new Error("the edited file did not match the planned change");
  return bom + body;
}

interface ApplyResult {
  applied: Fix[];
  failed: { fix: Fix; reason: string }[];
  backups: string | null;
  profileAdded: boolean;
}

export function applyFixes(plan: Plan, chosen: Fix[], opts: { home: string; now?: Date }): ApplyResult {
  const failed: ApplyResult["failed"] = [];
  const loadsSecrets = (profile: string) => profile.includes(shellPath(plan.secretsFile, opts.home)) || profile.includes(plan.secretsFile);
  const moving = chosen.filter((fix) => fix.secrets.length);
  if (moving.length) {
    const profile = plan.profile && !loadsSecrets(fileText(plan.profile.path) ?? "") ? [plan.profile.path] : [];
    const refused = [plan.secretsFile, ...profile].find((path) => !isEditable(path));
    if (refused) for (const fix of moving) failed.push({ fix, reason: `${tildify(refused, opts.home)} is not valid UTF-8` });
  }
  const byFile = groupBy(chosen.filter((fix) => !failed.some((f) => f.fix === fix)), (fix) => fix.file);

  const texts = new Map<string, { raw: Buffer; before: string; after: string }>();
  for (const [file, fixes] of byFile) {
    const ops = fixes.flatMap((f) => f.ops).filter((op): op is Exclude<Op, { type: "chmod" }> => op.type !== "chmod");
    if (!ops.length) continue;
    try {
      const raw = readFileSync(file);
      const before = utf8Text(raw);
      if (before === null) throw new Error("the file is not valid UTF-8");
      const after = editedText(file, before, ops);
      if (after !== before) texts.set(file, { raw, before, after });
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ? "the file could not be read" : (error as Error).message;
      for (const fix of fixes) if (fix.ops.some((op) => op.type !== "chmod")) failed.push({ fix, reason });
    }
  }
  const ok = chosen.filter((fix) => !failed.some((f) => f.fix === fix));

  const secrets = ok.flatMap((f) => f.secrets);
  let profileAdded = false;
  if (secrets.length) {
    mkdirSync(dirname(plan.secretsFile), { recursive: true, mode: 0o700 });
    updateText(plan.secretsFile, (current) => {
      const stored = parseSecrets(current);
      let text = current ?? "# MCP server secrets moved out of agent configs by toolstile audit --fix.\n# Only your user can read this file. Loaded by your shell; see the line in your shell profile.\n";
      for (const { name, value } of secrets) {
        if (stored.get(name) === value) continue;
        if (stored.has(name)) throw new Error("A saved secret changed; run --fix again.");
        stored.set(name, value);
        text = `${text.replace(/\n?$/, "\n")}export ${name}=${posixQuote(value)}\n`;
      }
      return text;
    }, 0o600);
    if (plan.profile) {
      const mode = existsSync(plan.profile.path) ? statSync(plan.profile.path).mode & 0o777 : 0o644;
      profileAdded = updateText(plan.profile.path, (current) => {
        const profile = current ?? "";
        if (loadsSecrets(profile)) return null;
        return `${profile}${profile && !profile.endsWith("\n") ? "\n" : ""}\n${plan.profile!.line}\n`;
      });
      if (profileAdded) chmodSync(plan.profile.path, mode);
    }
  }

  let backups: string | null = null;
  if (texts.size) {
    backups = join(dirname(plan.secretsFile), "backups", (opts.now ?? new Date()).toISOString().replace(/[:.]/g, "-"));
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    const used = new Set<string>();
    for (const file of texts.keys()) {
      const flat = tildify(file, opts.home).replace(/^~[\\/]/, "").replace(/[\\/:]/g, "_");
      let name = flat;
      for (let n = 2; used.has(name); n++) name = `${flat}.${n}`;
      used.add(name);
      atomicWrite(join(backups, name), texts.get(file)!.raw, 0o600);
    }
    for (const [file, { before, after }] of texts) writeText(file, after, before);
  }
  for (const fix of ok) for (const op of fix.ops) if (op.type === "chmod") chmodSync(op.file, op.mode);
  return { applied: ok, failed, backups, profileAdded };
}

interface FixRun extends PlanOptions {
  stdin: PromptInput;
  stdout: PromptOutput;
  style: Style;
  yes: boolean;
  dryRun: boolean;
}

export async function runFix(o: FixRun): Promise<number> {
  const s = o.style;
  const { width, para } = layout(o.stdout.columns);
  const out = (text = "") => o.stdout.write(`${text}\n`);
  out();
  out(`${s.bold("toolstile audit --fix")} ${s.dim("· nothing changes until you confirm")}`);
  out();

  const d = discover(o);
  const before = auditDiscovery(d, o.home);
  const plan = await planFixes(o, d);
  if (plan.lookedUp) { out(s.dim(`Looked up the current version of ${plural(plan.lookedUp, "package")} on npm or PyPI.`)); out(); }
  if (plan.older.length) {
    const file = tildify(plan.secretsFile, o.home);
    out(s.bold(`Older names in ${file} (${plan.older.length})`));
    out(para("An earlier --fix saved these under names other tools may read. Your agents keep working with them, and --fix leaves them alone. To rename one, edit it by hand, then open a new terminal and restart your agents.", "  "));
    for (const { name, rename, usedBy, passedBy } of plan.older) {
      const steps = [
        passedBy.length && `${listNames(passedBy)} ${passedBy.length === 1 ? "needs" : "need"} this exact name. Start the server through a script that sets it from ${rename}, and pass that name on instead.`,
        usedBy.length && `rename it to ${rename} in that file and in ${listNames(usedBy)}.`,
        !usedBy.length && !passedBy.length && "no config checked here refers to it. Delete its line once nothing else needs it.",
      ].filter(Boolean);
      out(para(`${s.sev("medium", "•")} ${name}: ${s.dim(steps.join(" "))}`, "    ").replace(/^ {4}/, "  "));
    }
    out();
  }
  if (!plan.fixes.length && !plan.manual.length) { out(before.grade === null ? "No MCP servers found." : "Nothing to fix."); out(); return 0; }

  if (plan.fixes.length) {
    out(s.bold(`Changes it can make (${plan.fixes.length})`));
    out();
    const pad = " ".repeat(13);
    plan.fixes.forEach((fix, i) => {
      const off = fix.checked ? "" : s.dim("  (off at first: changes how the agent works)");
      out(`  ${`${i + 1}.`.padEnd(4)}${s.sev(fix.severity, fix.severity.toUpperCase().padEnd(7))}${fix.label}${off}`);
      for (const c of fix.changes) {
        const where = `${tildify(fix.file, o.home)}  ${c.where}`;
        out(s.dim(where.length <= width - 13 ? `${pad}${where}` : para(where, pad)));
        out(`${pad}${s.sev("high", "-")} ${c.from}`);
        out(`${pad}${s.grade("A", "+")} ${c.to}`);
      }
    });
    out();
    if (plan.fixes.some((f) => f.secrets.length || f.rule === "plaintext-secret") && plan.profile) {
      out(para(`Moved secrets are saved in ${tildify(plan.secretsFile, o.home)}, which only you can read, and loaded by one line in ${tildify(plan.profile.path, o.home)}. Original files are backed up first.`, "  "));
      out();
    }
  }
  if (plan.manual.length) {
    out(s.bold(`Needs a change by hand (${plan.manual.length})`));
    for (const m of plan.manual) out(para(`${s.sev(m.severity, "•")} ${m.subject}: ${s.dim(m.reason)}`, "    ").replace(/^ {4}/, "  "));
    out(s.dim(para("Run toolstile audit for the reasons and fixes.", "  ")));
    out();
  }
  if (!plan.fixes.length || o.dryRun) return 0;

  let chosen: Fix[];
  if (o.yes) chosen = plan.fixes.filter((f) => f.checked);
  else if (o.stdin.isTTY && o.stdout.isTTY) {
    const picked = await checklist("Apply which changes?", plan.fixes.map((f, i) => ({ label: `${i + 1}. ${f.label}`, checked: f.checked })), o.stdin, o.stdout);
    if (!picked) { out("Cancelled; nothing changed."); return 0; }
    chosen = plan.fixes.filter((_, i) => picked[i]);
  } else {
    out("Nothing changed. Run this in a terminal to choose changes, or add --yes to apply the ones that start selected.");
    return 0;
  }
  if (!chosen.length) { out("Nothing selected; nothing changed."); return 0; }

  const result = applyFixes(plan, chosen, o);
  out();
  for (const fix of result.applied) out(`  ${s.bold("✓")} ${fix.label}`);
  for (const { fix, reason } of result.failed) out(`  ${s.sev("high", "✗")} ${fix.label}: ${reason}; left unchanged`);
  out();
  if (result.backups) out(s.dim(para(`Original files: ${tildify(result.backups, o.home)} (they still hold any moved secrets; delete them once your agents work).`, "  ")));
  if (result.applied.some((f) => f.rule === "plaintext-secret")) {
    const load = `. ${shellPath(plan.secretsFile, o.home)}`;
    out(para(`Next: open a new terminal (or run ${s.bold(load)}) and restart your agents, so they start with the new variables.${result.profileAdded ? ` Added the line that loads them to ${tildify(plan.profile!.path, o.home)}.` : ""} Rotate any secret that was in a shared or synced file.`, "  "));
  }
  const after = audit(o);
  if (before.grade !== null && after.grade !== null) {
    out();
    out(`  ${s.grade(before.grade, `Grade ${before.grade}`)} ${s.dim(`${before.score}`)} → ${s.bold(s.grade(after.grade, `Grade ${after.grade}`))} ${s.dim(`${after.score}/100`)}`);
  }
  out();
  return result.failed.length ? 1 : 0;
}
