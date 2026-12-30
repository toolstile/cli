import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { findArgSecrets, findCommandSecret, findSecret, findUrlSecret, type Hit, MASK, masker, resolved } from "./secrets.js";
import { isLoopback } from "./servers.js";
import { splitCommand, splitScript, unquoted } from "./shell.js";
import { argKeys, CLIENT_NAMES, pointerJoin, type Discovery } from "./sources.js";
import type { ClientId, Finding, Location, ServerEntry } from "./types.js";

const withoutEndSlashes = (path: string) => path.replace(/(?<!\/)\/+$/, "");

export function groupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K | null | undefined): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null || key === undefined) continue;
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
}

export const serverLabel = (s: ServerEntry) => `${s.name} (${CLIENT_NAMES[s.client]})`;
const at = (s: ServerEntry, ...keys: string[]): Location => ({ file: s.file, pointer: keys.reduce(pointerJoin, s.pointer) });

export interface Secret {
  server: ServerEntry;
  location: Location;
  keys: string[];
  kind: string;
  hash: string;
  value: string;
  parts: string[];
}

const hash = (v: string) => createHash("sha256").update(v.trim()).digest("hex");

export function secretsOf(s: ServerEntry): Secret[] {
  const out: Secret[] = [];
  const add = (value: string, hit: Hit | null | undefined, ...keys: string[]) => {
    if (hit) out.push({ server: s, location: at(s, ...keys), keys, kind: hit.label, hash: hash(hit.parts[0]!), value, parts: hit.parts });
  };
  for (const [k, v] of Object.entries(s.env)) add(v, findSecret(k, v), s.envKey, k);
  for (const [k, v] of Object.entries(s.headers)) add(v, findSecret(k, v), s.headerKeys[k] ?? "headers", k);
  for (const [k, v] of Object.entries(s.extraSecrets)) add(v, findSecret(k, v), k);
  for (const { index, hit } of findArgSecrets(s.args)) add(s.args[index]!, hit, ...argKeys(s, index));
  if (!s.args.length && s.command && /\s/.test(s.command.trim())) add(s.command, findCommandSecret(s.command), "command");
  if (s.url) add(s.url, findUrlSecret(s.url), "url");
  return out;
}

const LAUNCHERS: Record<string, "npm" | "pypi"> = { npx: "npm", bunx: "npm", pnpx: "npm", uvx: "pypi" };
const base = (p: string) => win32.basename(posix.basename(p)).replace(/\.(cmd|exe)$/i, "");
const WSL_VALUED = new Set(["-d", "--distribution", "--distribution-id", "-u", "--user", "--cd", "--shell-type"]);

function afterWrapper(list: string[], start: number): number {
  const name = base(list[start] ?? "").toLowerCase();
  let j = start + 1;
  if (name === "cmd") {
    while (j < list.length && /^\/[a-z]$/i.test(list[j]!) && !/^\/[ck]$/i.test(list[j]!)) j++;
    return /^\/[ck]$/i.test(list[j] ?? "") ? j + 1 : start;
  }
  if (name === "wsl") {
    while (j < list.length) {
      const a = list[j]!;
      if (WSL_VALUED.has(a)) j += 2;
      else if (a === "-e" || a === "--exec" || a === "--") return j + 1;
      else if (a.startsWith("-")) j++;
      else break;
    }
    return j;
  }
  return start;
}

export function words(s: ServerEntry): { list: string[]; arg: number[] } {
  if (!s.command) return { list: [], arg: [] };
  const oneString = s.args.length === 0 && /\s/.test(s.command.trim());
  let list = oneString ? splitCommand(s.command) : [s.command, ...s.args];
  let arg = oneString ? list.map(() => -1) : list.map((_, i) => i - 1);
  let start = 0;
  for (;;) {
    const next = afterWrapper(list, start);
    if (next === start || next >= list.length) break;
    start = next;
    if (start === list.length - 1 && /\s/.test(list[start]!.trim())) {
      const from = arg[start]!;
      list = splitCommand(list[start]!);
      arg = list.map(() => from);
      start = 0;
    }
  }
  return { list: list.slice(start), arg: arg.slice(start) };
}

interface Command { list: string[]; arg: number[]; }

const SHELL = /^(ba|z|da|k|fi)?sh$/i;

/**
 * What a server runs: its own command first, then the commands of each script it gives to a shell with -c.
 * `unsplit` holds the scripts that cannot be split with certainty, to be looked through as text.
 */
function commandsOf(s: ServerEntry): { own: Command; scripted: Command[]; unsplit: { text: string; arg: number }[] } {
  const own = words(s);
  const scripted: Command[] = [];
  const unsplit: { text: string; arg: number }[] = [];
  const read = ({ list, arg }: Command) => {
    const shell = list.findIndex((w) => SHELL.test(base(w)));
    const flag = shell === -1 ? -1 : list.findIndex((w, i) => i > shell && /^-[a-z]*c$/.test(w));
    const text = flag === -1 ? undefined : list[flag + 1];
    if (!text) return;
    const at = arg[flag + 1]!;
    const { commands, certain } = splitScript(text);
    if (!certain) unsplit.push({ text: unquoted(text), arg: at });
    for (const words of commands) {
      const command = { list: words, arg: words.map(() => at) };
      scripted.push(command);
      read(command);
    }
  };
  read(own);
  return { own, scripted, unsplit };
}

interface Package {
  registry: "npm" | "pypi" | "docker";
  name: string;
  version: string | null;
  wordIndex: number;
  argIndex: number;
}

const VALUED_FLAGS = new Set([
  "-p", "--package", "--from", "--with", "-e", "--env", "-v", "--volume", "--name",
  "--network", "--mount", "--env-file", "-w", "--workdir", "--entrypoint", "-u", "--user", "--python",
]);

export function packageOf(s: ServerEntry): Package | null {
  const { list: w, arg } = words(s);
  if (!w.length) return null;
  const cmd = base(w[0]!).toLowerCase();
  const sub = w.slice(1);
  let registry: Package["registry"] | undefined = LAUNCHERS[cmd];
  let skip = 0;
  if (!registry) {
    if (cmd === "pipx" && sub[0] === "run") [registry, skip] = ["pypi", 1];
    else if (((cmd === "pnpm" || cmd === "yarn" || cmd === "bun") && sub[0] === "dlx") || (cmd === "bun" && sub[0] === "x")) [registry, skip] = ["npm", 1];
    else if (cmd === "uv" && sub[0] === "tool" && sub[1] === "run") [registry, skip] = ["pypi", 2];
    else if (cmd === "docker" && sub[0] === "run") [registry, skip] = ["docker", 1];
  }
  if (!registry) return null;
  const rest = sub.slice(skip);
  const offset = 1 + skip;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") continue;
    if (a.startsWith("-")) {
      if (VALUED_FLAGS.has(a)) {
        if ((a === "--package" || a === "-p" || a === "--from") && registry !== "docker")
          return parsePackage(registry, rest[i + 1] ?? "", offset + i + 1, arg[offset + i + 1] ?? -1);
        i++;
      }
      continue;
    }
    return parsePackage(registry, a, offset + i, arg[offset + i] ?? -1);
  }
  return null;
}

function parsePackage(registry: Package["registry"], spec: string, wordIndex: number, argIndex: number): Package | null {
  if (!spec) return null;
  const where = { wordIndex, argIndex };
  if (registry === "docker") {
    const at = spec.indexOf("@sha256:");
    if (at > 0) return { registry, name: spec.slice(0, at), version: spec.slice(at + 1), ...where };
    const colon = spec.lastIndexOf(":");
    return colon > spec.lastIndexOf("/")
      ? { registry, name: spec.slice(0, colon), version: spec.slice(colon + 1), ...where }
      : { registry, name: spec, version: null, ...where };
  }
  if (registry === "pypi") {
    const m = /^([A-Za-z0-9._\-[\],]+?)(?:(==|@|>=|~=)(.+))?$/.exec(spec);
    return m ? { registry, name: m[1]!, version: m[2] === "==" || m[2] === "@" ? m[3]! : null, ...where } : null;
  }
  if (/^(https?:|git\+|file:|\.|\/)/.test(spec)) return null;
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at > 0
    ? { registry, name: spec.slice(0, at), version: spec.slice(at + 1), ...where }
    : { registry, name: spec, version: null, ...where };
}

export const isPinned = (p: Package) =>
  p.version !== null && p.version !== "latest" && p.version !== "next" && !/[\^~*xX><]/.test(p.version) &&
  (p.registry !== "npm" || /^\d+\.\d+\.\d+/.test(p.version) || p.version.startsWith("sha"));

function identityOf(s: ServerEntry): string | null {
  if (s.url) {
    try { const u = new URL(s.url); return `url:${u.host}${withoutEndSlashes(u.pathname)}`; }
    catch { return `url:${s.url}`; }
  }
  const pkg = packageOf(s);
  if (pkg) return `${pkg.registry}:${pkg.name.toLowerCase()}`;
  const w = words(s).list;
  return w.length ? `cmd:${w.join(" ")}` : null;
}

function insecureHttpUrl(url: string): URL | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && !isLoopback(u.hostname) && u.hostname !== "0.0.0.0" && !u.hostname.endsWith(".localhost") ? u : null;
  } catch { return null; }
}

/** The plain http:// address a server is reached at, in its own `url` or passed to mcp-remote. */
export function insecureRemote(s: ServerEntry): { host: string; keys: string[] } | null {
  const own = s.url && insecureHttpUrl(resolved(s.url));
  if (own) return { host: own.host, keys: ["url"] };
  const { own: command, scripted, unsplit } = commandsOf(s);
  const keysOf = (index: number) => (index >= 0 ? argKeys(s, index) : ["command"]);
  for (const { list, arg } of [command, ...scripted]) {
    const bridge = list.findIndex((w) => /(^|[\\/])mcp-remote(@[^\\/]*$|\.cmd$|[\\/]|$)/.test(w));
    if (bridge === -1) continue;
    const target = list.findIndex((w, i) => i > bridge && /^https?:\/\//i.test(resolved(w)));
    const url = target === -1 ? null : insecureHttpUrl(resolved(list[target]!));
    if (url) return { host: url.host, keys: keysOf(arg[target]!) };
  }
  for (const { text, arg } of unsplit) {
    if (!/\bmcp-remote\b/.test(text)) continue;
    const url = [...text.matchAll(/http:\/\/[^\s`;|&<>()]+/gi)].map(([u]) => insecureHttpUrl(resolved(u))).find((u) => u !== null);
    if (url) return { host: url.host, keys: keysOf(arg) };
  }
  return null;
}

const CONTAINER = /^(docker|podman)$/i;
const CONTAINER_SWITCHES = new Set([
  "--detach", "--disable-content-trust", "--env-host", "--help", "--init", "--interactive", "--no-healthcheck", "--no-hosts", "--no-hostname",
  "--oom-kill-disable", "--privileged", "--publish-all", "--quiet", "--read-only", "--replace", "--rm", "--rmi", "--sig-proxy", "--tty", "--use-api-socket",
]);

/** The options before the image of a `docker run` or `podman run`, each with its value. */
function containerOptions([command, ...rest]: string[]): [name: string, value: string | null][] {
  if (!CONTAINER.test(base(command ?? ""))) return [];
  const out: [string, string | null][] = [];
  let running = false;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (!running && word === "container") continue;
    if (!running && word === "run") { running = true; continue; }
    if (word === "--" || !word.startsWith("-")) break;
    let [, name, value] = /^(--[^=]+)(?:=([^]*))?$/.exec(word) ?? [];
    let isSwitch = CONTAINER_SWITCHES.has(name ?? "");
    if (!name) {
      const [, , letter, rest] = /^-([diPqt]*)([a-zA-Z]?)=?([^]*)$/.exec(word) ?? [];
      name = `-${letter ?? ""}`;
      value = rest || undefined;
      isSwitch = !letter;
    }
    if (value === undefined && !isSwitch) {
      const next = rest[i + 1] ?? "-";
      if (!/^--?[A-Za-z]|^-$/.test(next) && (running || next !== "run")) value = rest[++i];
    }
    if (running) out.push([name, value ?? null]);
  }
  return running ? out : [];
}

export function containerRisks(s: ServerEntry): string[] {
  const { own, scripted, unsplit } = commandsOf(s);
  const runs = [own.list, ...scripted.map(({ list }) => list.slice(Math.max(0, list.findIndex((w) => CONTAINER.test(base(w))))))];
  const risks = runs.flatMap(containerOptions).flatMap(([name, value]) => {
    if (name === "--privileged") return value && /^(false|0|f)$/i.test(value) ? [] : [name];
    if (name === "--net" || name === "--network") return /^(name=)?host([:,]|$)/.test(value ?? "") ? [`${name}=host`] : [];
    if (name !== "-v" && name !== "--volume" && name !== "--mount") return [];
    return /docker\.sock\b/.test(value ?? "") ? ["the Docker socket"] : /podman\.sock\b/.test(value ?? "") ? ["the Podman socket"] : [];
  });
  for (const { text } of unsplit) {
    const tool = /\b(docker|podman)\b/i.exec(text);
    if (!tool || !/\brun\b/i.test(text.slice(tool.index))) continue;
    if (/--privileged(?!=(?:false|0|f)\b)(?![\w-])/i.test(text)) risks.push("--privileged");
    const network = /(--net(?:work)?)[=\s]+(?:name=)?host(?![\w.-])/.exec(text);
    if (network) risks.push(`${network[1]}=host`);
    const socket = /\b(docker|podman)\.sock\b/.exec(text);
    if (socket) risks.push(socket[1] === "docker" ? "the Docker socket" : "the Podman socket");
  }
  return [...new Set(risks)];
}

export function broadRoots(s: ServerEntry, home: string): string[] {
  const pkg = packageOf(s);
  if (!pkg || !/server-filesystem|mcp-server-filesystem|filesystem-mcp/i.test(pkg.name)) return [];
  const homes = new Set([home, withoutEndSlashes(home), "~", "~/", "$HOME", "${HOME}", "%USERPROFILE%"]);
  return words(s).list.slice(pkg.wordIndex + 1)
    .filter((a) => a === "/" || /^[A-Za-z]:\\?$/.test(a) || homes.has(a) || homes.has(withoutEndSlashes(a)));
}

export const SEVERITY_ORDER = { high: 0, medium: 1, low: 2, info: 3 } as const;
const TOOLSTILE = /^(url:([a-z0-9-]+\.)*toolstile\.com\/|npm:toolstile$)/i;

export const RULES: Record<string, { heading: string; why: string; fix: string }> = {
  "plaintext-secret": {
    heading: "Plaintext secrets",
    why: "Anything that can read these files can use the credentials, including backups, dotfile syncs and other tools.",
    fix: "Move them into environment variables, or use the server's OAuth sign-in. Rotate any secret in a file that was shared or synced.",
  },
  "insecure-transport": {
    heading: "Unencrypted remote servers",
    why: "Requests, tool results and any credentials travel over plain http://.",
    fix: "Use the server's https:// endpoint.",
  },
  "privileged-container": {
    heading: "Containers with host-level access",
    why: "--privileged, the Docker or Podman socket and host networking give the server effective control of this machine.",
    fix: "Remove them unless the server truly needs them.",
  },
  "copied-secret": {
    heading: "Credentials copied into several files",
    why: "Rotating or revoking one of these means finding every copy.",
    fix: "Keep one copy in your environment or keychain and reference it from each client, or route the clients through one gateway.",
  },
  "readable-config": {
    heading: "Files with secrets that other accounts can read",
    why: "The file and every folder above it are open, so other accounts on this machine can read the secrets.",
    fix: "Restrict each file to your user with chmod 600.",
  },
  "unpinned-package": {
    heading: "Unpinned packages",
    why: "Each start runs whatever version is newest, so a compromised or broken release runs with the server's access.",
    fix: "Pin an exact version (an image digest or exact tag for Docker).",
  },
  "broad-filesystem": {
    heading: "Filesystem servers with broad access",
    why: "The allowed root includes SSH keys, cloud credentials and every other config file.",
    fix: "Allow only the project folders the agent needs.",
  },
  "auto-approved-tools": {
    heading: "Tools that run without asking",
    why: "A prompt injection in a web page, issue or email the agent reads can call these, including write and delete tools.",
    fix: "Approve specific read-only tools (mcp__server__tool) instead of whole servers.",
  },
};

export const posixQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const shellQuote = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : posixQuote(value));

export function shellPath(path: string, home: string): string {
  return home && path.startsWith(home + "/") ? `~/${shellQuote(path.slice(home.length + 1))}` : shellQuote(path);
}

/** Hides the config's secrets in names and values the results repeat from it. */
export function maskerFor(d: Discovery): (text: string) => string {
  const names = d.servers.flatMap((s) => {
    const pkg = packageOf(s);
    return [...s.path, s.name, insecureRemote(s)?.host ?? "", ...Object.keys(s.env), ...Object.keys(s.headers), ...s.autoApproved, ...(pkg ? [pkg.name, pkg.version ?? ""] : [])];
  });
  return masker(d.servers.flatMap(secretsOf).flatMap((s) => s.parts), [...names, ...d.approvals.map((a) => a.subject)]);
}

export function runChecks(d: Discovery, home: string): Finding[] {
  const findings: Finding[] = [];
  const secrets = d.servers.flatMap(secretsOf);
  const byServer = groupBy(secrets, (s) => s.server);

  const counted = new Set<string>();
  for (const [server, list] of byServer) {
    const fresh = new Set(list.map((s) => s.hash).filter((h) => !counted.has(h)));
    fresh.forEach((h) => counted.add(h));
    const kinds = [...new Set(list.map((s) => s.kind))].join(", ");
    const one = list.length === 1;
    const what = one ? `${/^[aeiou]/i.test(kinds) ? "An" : "A"} ${kinds} is` : `${list.length} secrets (${kinds}) are`;
    findings.push({
      rule: "plaintext-secret",
      severity: "high",
      title: `Plaintext secret in ${serverLabel(server)}`,
      subject: serverLabel(server),
      note: kinds,
      detail: `${what} written directly into the config file. Anything that can read the file, including backups, dotfile syncs and other tools, can use ${one ? "it" : "them"}.`,
      fix: "Reference an environment variable instead (for example ${API_TOKEN}, or \"Bearer ${API_TOKEN}\" in a header), or use the server's OAuth sign-in. Rotate the secret if the file was ever shared or synced.",
      locations: list.map((s) => s.location),
      weight: 10 * fresh.size,
    });
  }

  for (const list of groupBy(secrets, (s) => s.hash).values()) {
    const files = new Set(list.map((s) => s.location.file));
    if (files.size < 2) continue;
    const clientNames = [...new Set(list.map((s) => CLIENT_NAMES[s.server.client]))].join(", ");
    findings.push({
      rule: "copied-secret",
      severity: "medium",
      title: `Same ${list[0]!.kind} copied into ${files.size} files`,
      subject: `${list[0]!.kind} in ${[...new Set(list.map((s) => s.server.name))].join(", ")}`,
      note: clientNames,
      detail: `One credential is pasted into ${files.size} separate config files (${clientNames}). Rotating or revoking it means finding every copy.`,
      fix: RULES["copied-secret"]!.fix,
      locations: list.map((s) => s.location),
      weight: 2,
    });
  }

  const secretFiles = new Set(secrets.map((s) => s.location.file));
  for (const f of d.files) {
    if (f.mode === undefined || !f.exposure || !secretFiles.has(f.path)) continue;
    const [open, who] = f.exposure === "others" ? ["everyone", "every account on this machine"] : ["its group", "other accounts in that group"];
    const mode = f.mode.toString(8).padStart(3, "0");
    findings.push({
      rule: "readable-config",
      severity: "medium",
      title: "Config file with secrets is readable by other accounts",
      subject: f.path,
      note: `permissions ${mode}, open to ${open}`,
      detail: `This file holds plaintext secrets and has permissions ${mode}, and every folder above it is open to ${open}, so ${who} can read it.`,
      fix: `Restrict it to your user: chmod 600 ${shellPath(f.path, home)}`,
      locations: [{ file: f.path, pointer: "(file permissions)" }],
      weight: 4,
    });
  }

  for (const s of d.servers) {
    const insecure = insecureRemote(s);
    if (insecure) {
      findings.push({
        rule: "insecure-transport",
        severity: "high",
        title: `Unencrypted remote server: ${serverLabel(s)}`,
        subject: serverLabel(s),
        note: `http://${insecure.host}`,
        detail: `${insecure.host} is reached over plain http://, so requests, tool results and any credentials travel unencrypted.`,
        fix: RULES["insecure-transport"]!.fix,
        locations: [at(s, ...insecure.keys)],
        weight: 10,
      });
    }

    const pkg = packageOf(s);
    if (pkg && !isPinned(pkg)) {
      const where = pkg.registry === "docker" ? "image" : "package";
      const location = pkg.argIndex >= 0 ? at(s, ...argKeys(s, pkg.argIndex)) : at(s, "command");
      const isSecret = byServer.get(s)?.some((x) => x.location.pointer === location.pointer && x.parts.some((part) => `${pkg.name}@${pkg.version}`.includes(part)));
      const name = isSecret ? MASK : pkg.name;
      const spec = isSecret ? MASK : `${name}${pkg.version ? `@${pkg.version}` : ""}`;
      findings.push({
        rule: "unpinned-package",
        severity: "medium",
        title: `Unpinned ${where}: ${serverLabel(s)}`,
        subject: serverLabel(s),
        note: spec,
        detail: `${spec} resolves to whatever version is newest each time the server starts, so a compromised or broken release runs with this server's access.`,
        fix: pkg.registry === "docker"
          ? `Pin an image digest or exact tag, for example ${name}:<version>.`
          : `Pin an exact version, for example ${name}${pkg.registry === "pypi" ? "==" : "@"}<version>.`,
        locations: [location],
        weight: 4,
      });
    }

    const risky = containerRisks(s);
    if (risky.length) {
      findings.push({
        rule: "privileged-container",
        severity: "high",
        title: `Container with host-level access: ${serverLabel(s)}`,
        subject: serverLabel(s),
        note: risky.join(", "),
        detail: `The server runs with ${risky.join(", ")}, which gives it effective control of the host.`,
        fix: "Remove --privileged, host networking and the Docker or Podman socket unless the server truly needs them.",
        locations: [at(s, s.args.length ? s.argsKey : "command")],
        weight: 10,
      });
    }

    const roots = broadRoots(s, home);
    if (roots.length) {
      findings.push({
        rule: "broad-filesystem",
        severity: "medium",
        title: `Filesystem server can read ${roots.includes("/") ? "the whole disk" : "your whole home folder"}: ${serverLabel(s)}`,
        subject: serverLabel(s),
        note: `allowed root ${roots.join(", ")}`,
        detail: `Allowed root ${roots.join(", ")} includes SSH keys, cloud credentials and every other config file.`,
        fix: RULES["broad-filesystem"]!.fix,
        locations: [at(s, s.argsKey)],
        weight: 4,
      });
    }

    if (s.autoApproved.length) {
      findings.push({
        rule: "auto-approved-tools",
        severity: "low",
        title: `${s.autoApproved.length} tool${s.autoApproved.length === 1 ? "" : "s"} run without asking: ${serverLabel(s)}`,
        subject: serverLabel(s),
        note: `${s.autoApproved.slice(0, 4).join(", ")}${s.autoApproved.length > 4 ? `, +${s.autoApproved.length - 4} more` : ""}`,
        detail: `Auto-approved: ${s.autoApproved.slice(0, 6).join(", ")}${s.autoApproved.length > 6 ? ", …" : ""}. A prompt injection in any content the agent reads can call these.`,
        fix: "Keep auto-approval to read-only tools.",
        locations: [at(s)],
        weight: 1,
      });
    }
  }

  for (const a of d.approvals) {
    const all = a.subject === "mcp__*" || a.subject.startsWith("every");
    findings.push({
      rule: "auto-approved-tools",
      severity: "medium",
      title: all
        ? `${CLIENT_NAMES[a.client]} approves ${a.subject === "mcp__*" ? "every MCP tool" : a.subject} without asking`
        : `${CLIENT_NAMES[a.client]} runs every tool of ${a.subject.replace(/^mcp__/, "").replace(/__\*$/, "")} without asking`,
      subject: `${a.subject} (${CLIENT_NAMES[a.client]})`,
      note: all ? "every tool" : "every tool of the server",
      detail: `Permission rule ${a.subject} skips the confirmation prompt, including for write and delete tools. A prompt injection in a web page, issue or email the agent reads can call them.`,
      fix: "Allow specific read-only tools (mcp__server__tool) instead of whole servers.",
      locations: [a.location],
      weight: 4,
    });
  }

  for (const list of groupBy(d.servers, (s) => { const id = identityOf(s); return id && !TOOLSTILE.test(id) ? id : null; }).values()) {
    const clients = [...new Set(list.map((s) => s.client))] as ClientId[];
    if (clients.length < 2) continue;
    const names = clients.map((c) => CLIENT_NAMES[c]).join(", ");
    findings.push({
      rule: "duplicated-server",
      severity: "info",
      title: `${list[0]!.name} is set up separately in ${clients.length} clients`,
      subject: list[0]!.name,
      note: names,
      detail: `Configured in ${names}. Each copy has its own settings and sign-in to keep in sync and revoke.`,
      fix: "Nothing to fix; listed so you know where each copy lives.",
      locations: list.map((s) => at(s)),
      weight: 0,
    });
  }

  const hide = maskerFor(d);
  return findings.map((f) => ({
    ...f,
    title: hide(f.title), subject: hide(f.subject), note: hide(f.note), detail: hide(f.detail), fix: hide(f.fix),
    locations: f.locations.map((l) => ({ file: l.file, pointer: hide(l.pointer) })),
  })).sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

export function score(findings: Finding[]): { score: number; grade: string } {
  const weight = findings.reduce((n, f) => n + f.weight, 0);
  const total = Math.round(100 / (1 + weight / 50));
  const grade = total >= 90 ? "A" : total >= 75 ? "B" : total >= 60 ? "C" : total >= 40 ? "D" : "F";
  return { score: total, grade };
}
