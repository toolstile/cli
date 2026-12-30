import { replaceSubstitutions, splitCommand, splitScript } from "./shell.js";

/** Secret detection. Values are only classified here; callers never print them. `parts` hold the secret text itself, for hashing and masking. */

const PATTERNS: [RegExp, string][] = [
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, "GitHub token"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "GitHub token"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, "GitLab token"],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, "Anthropic API key"],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/, "OpenAI API key"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\bxapp-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bAIza[0-9A-Za-z_-]{35}/, "Google API key"],
  [/\blin_(?:api|oauth)_[A-Za-z0-9]{30,}/, "Linear API key"],
  [/\b(?:ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{40,})/, "Notion token"],
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{20,}/, "Stripe key"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/, "SendGrid key"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "npm token"],
  [/\bsntr[ysu]_[A-Za-z0-9_=-]{30,}/, "Sentry token"],
  [/\bdop_v1_[a-f0-9]{64}\b/, "DigitalOcean token"],
  [/\bhf_[A-Za-z0-9]{30,}/, "Hugging Face token"],
  [/\bfig[dhu]_[A-Za-z0-9_-]{30,}/, "Figma token"],
  [/\bpplx-[A-Za-z0-9]{40,}/, "Perplexity API key"],
  [/\bgsk_[A-Za-z0-9]{40,}/, "Groq API key"],
  [/\bATATT3[A-Za-z0-9_=-]{40,}/, "Atlassian API token"],
  [/\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/, "Shopify token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  // Looks ahead for the other two parts once, before it looks for where the first one starts.
  [/(?<![\w-])(?=[\w-]+\.eyJ[\w-]{10,}\.[\w-]{10,})(?:[\w-]*?-)??(eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})/, "JWT"],
  // The same, for what follows the scheme.
  [/(?<![a-z0-9+.-])(?=[a-z0-9+.-]+:\/\/[^\s:/@]+:[^\s@/]{3,}@)[a-z0-9+.-]*?\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@/i, "password in connection string"],
];

const ALL_PATTERNS = PATTERNS.map(([re, label]) => [new RegExp(re.source, `${re.flags}g`), label] as const);

const SECRET_KEY =
  /(token|secret|passw(or)?d|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|auth|bearer|session|cookie|\bpat\b|_pat$|^pat_|(^|[_-])key$)/i;
const NOT_SECRET_KEY =
  /(url|uri|endpoint|host|port|path|file|dir|type|mode|enabled|header|name|user(name)?|id|region|scope|scopes|method|env_var|_var|public[_-]?key)$/i;
const PLACEHOLDER =
  /^(<.*>|\{.*\}|\[.*\]|x{4,}|\*{3,}|\.{3,}|your[-_ ].*|change[-_ ]?me|todo|placeholder|example|redacted|none|null|undefined|true|false|test|secret|token)$/i;
const FILLER = /x{8,}|\*{4,}|\.{3}|<[^<>]*>|\byour[-_]/i;
const isFiller = (text: string) => PLACEHOLDER.test(text) || FILLER.test(text);

export interface Hit { label: string; parts: string[]; }

/** One hit for all secrets found in one place: the first label, and every secret so each can be hidden. */
function merge(hits: (Hit | null)[]): Hit | null {
  const found = hits.filter((hit) => hit !== null);
  return found.length ? { label: found[0]!.label, parts: [...new Set(found.flatMap((hit) => hit.parts))] } : null;
}

/** Stands in for a variable reference, so the text around it can be checked on its own. */
const REF = "\0";
const BARE_REF = /^([A-Za-z][\w-]*\s+)?(?:\$(?:env:)?[A-Za-z_]\w*|%[A-Za-z_]\w*%)$/;

/** Tells a command from the characters a generated password can hold between two backticks. */
const COMMAND = /\s|^[a-z~./][a-z~./_<-]*$/;

/** The most text one printf may print here, so a short format repeated over many arguments cannot stall the audit. */
const PRINTF_LIMIT = 100_000;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'" };

/**
 * What printf prints for a format and its arguments, with the format repeated until no argument is left. When that
 * cannot be told, the words of the format and the arguments, kept apart so that each is checked on its own.
 */
function formatted(words: string[]): string {
  // \x01 marks a held substitution below, so the text may not hold any of its own.
  const [first = "", ...args] = (words[0] === "--" ? words.slice(1) : words).map((word) => word.replaceAll("\x01", ""));
  // A % inside a substitution belongs to the command in it, not to this format.
  const held: string[] = [];
  const format = replaceSubstitutions(first, (_script, whole) => `\x01${held.push(whole) - 1}\x01`);
  const restore = (text: string) => text.replace(/\x01(\d+)\x01/g, (mark, i: string) => held[Number(i)] ?? mark);
  const unknown = () =>
    restore([...format.split(/%[^%a-zA-Z]*[a-zA-Z]|\\./).filter((part) => /\w/.test(part)), ...args.filter(Boolean)].join(REF));

  let out = "";
  let next = 0;
  let clear = true;
  for (let pass = 1; pass === 1 || next < args.length; pass++) {
    const before = next;
    out += format.replace(/%(%|[-+ #0]*(?:[1-9]\d*)?(?:\.\d*)?[a-zA-Z])?|\\([^])?/g, (_all, conversion?: string, escape?: string) => {
      if (conversion === "%") return "%";
      if (conversion && /[sbqcdiouxXeEfFgG]$/.test(conversion)) return args[next++] ?? "";
      const char = ESCAPES[escape ?? ""];
      if (char === undefined) clear = false;
      return char ?? "";
    });
    if (!clear || (next === before && args.length) || out.length + pass * first.length > PRINTF_LIMIT) return unknown();
  }
  return restore(out);
}

/**
 * What a command substitution puts in its place: REF, or the text when it only prints one, also when that text is
 * then encoded.
 */
function printed(script: string): string {
  const [first, ...rest] = splitScript(script).commands
    .map((words) => (/^(command|builtin)$/.test(words[0]!) ? words.slice(1) : words))
    .map(([program = "", ...args]) => [program.split("/").pop()!, ...args]);
  if (!first || !/^(echo|printf)$/.test(first[0]!) || rest.some(([command]) => !/^(base64|openssl|tr|cat|xxd)$/.test(command!))) return REF;
  // Marked before words are joined, so the text after a variable is not read as part of its name.
  const [program, ...args] = first.map((word) => word.replace(/\$\w+/g, REF));
  const text = program === "printf" ? formatted(args) : args.filter((word) => !/^-[neE]+$/.test(word)).join(" ");
  return text.replace(/(?<!\n)\n+$/, "");
}

/** Among the parts of a hit, says that not every secret could be told, so the report may not repeat any text of a config. */
const UNTOLD = "\x02";
const DEFAULT = /^(?:env:)?([A-Za-z_]\w*):[-=]([^]*)$/;

/**
 * The text with each ${NAME:-default} replaced by its default and any other ${...} by REF, in one pass. `defaults` holds
 * the ones with a secret's name. Defaults inside defaults repeat the same text, so there is a limit to what is copied.
 * `complete` is false past it.
 */
function withDefaults(source: string): { text: string; defaults: [name: string, value: string][]; complete: boolean } {
  const defaults: [string, string][] = [];
  const last: Record<string, string> = {}; // the last default collected for each strength of name
  const out: string[] = [];
  const open: number[] = []; // where in `out` each ${ that may still close is
  let room = 10_000 + 20 * source.length;
  let complete = true;
  /** Joins the pieces after `at` into one. */
  const inner = (at: number): string => {
    if (out.length > at + 2) {
      room -= out.length - at;
      out.push(out.splice(at + 1).join(""));
      room -= out[at + 1]!.length;
    }
    return out[at + 1] ?? "";
  };
  const collect = (name: string, value: string) => {
    const strength = nameStrength(name);
    if (!strength || last[strength] === value) return;
    room -= value.length;
    last[strength] = value;
    defaults.push([name, value]);
  };
  for (const piece of source.split(/(\$\{(?:(?:env:)?[A-Za-z_]\w*:[-=])?|[{}])/)) {
    const at = piece === "}" ? open.pop() : undefined;
    if (at === undefined) {
      if (piece.startsWith("${")) open.push(out.length);
      else if (piece === "{") open.length = 0; // a brace of its own keeps everything around it from being a reference
      if (piece) out.push(piece);
      continue;
    }
    const name = DEFAULT.exec(out[at]!.slice(2))?.[1];
    if (room < 0 && (!name || nameStrength(name))) complete = false;
    else if (name && nameStrength(name)) collect(name, inner(at));
    if (name) {
      if (out.length === at + 2) out[at] = out.pop()!;
      else out[at] = "";
      continue;
    }
    // The name itself can come from a default inside it.
    const m = complete ? DEFAULT.exec(inner(at)) : null;
    room -= m?.[0].length ?? 0;
    out.length = at;
    out.push(m ? m[2]! : REF);
    if (m) collect(m[1]!, m[2]!);
  }
  return { text: out.join(""), defaults, complete };
}

/**
 * The value with each variable reference replaced by its default, or by REF when it has none, and each command
 * substitution by what it prints. `scripts` holds the commands of those substitutions.
 */
function resolve(value: string): ReturnType<typeof withDefaults> & { scripts: string[] } {
  const scripts: string[] = [];
  const plain = replaceSubstitutions(value.trim(), (script, whole) => {
    if (!COMMAND.test(script)) return whole;
    scripts.push(script);
    return replaceSubstitutions(printed(script), printed);
  });
  const source = replaceSubstitutions(plain, (script, whole) => (COMMAND.test(script) ? REF : whole)).replace(/(?<!\$)\{(?:env|file):[^{}]+\}/g, REF);
  const { text, ...found } = withDefaults(source);
  return { text: text.replace(BARE_REF, `$1${REF}`), ...found, scripts };
}

export const resolved = (value: string) => resolve(value).text;
export const hasReference = (value: string) => value.trim() !== resolved(value);

/** The written-out pieces of a resolved value, longest first. */
const literals = (text: string) => text.split(REF).sort((a, b) => b.length - a.length);
const partsOf = (text: string) => literals(text).filter((part, i) => i === 0 || part.length >= 3);

function matchPattern(value: string): Hit | null {
  return merge(ALL_PATTERNS.flatMap(([re, label]) => [...value.matchAll(re)].map((m) => {
    const part = m[1] ?? m[0];
    return part.includes(REF) || BARE_REF.test(part) || FILLER.test(part) ? null : { label, parts: [part] };
  })));
}

const wordsOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const SECRET_WORD = /^(token|secret|password|passwd|passphrase|pwd|pat|jwt|bearer|credentials?|apikey|accesskey|secretkey|privatekey|sig|signature)$/;
const SECRET_KEY_KIND = /^(api|access|private|secret|auth)$/;
const PUBLIC_WORD = /^(public|publishable|site|sort|primary|foreign|cache|partition|object|idempotency|project|issue|group|page|next|continuation|cursor|sync|csrf|xsrf)$/;

/** Whole-word check of a parameter, header or variable name. `maybe` names count only when the value looks generated. */
function nameStrength(name: string): "secret" | "maybe" | null {
  const words = wordsOf(name);
  const last = words.at(-1) ?? "";
  const before = words.at(-2) ?? "";
  if (PUBLIC_WORD.test(before)) return null;
  if (SECRET_WORD.test(last)) return "secret";
  if (last === "key" || last === "auth") return !before || SECRET_KEY_KIND.test(before) ? "secret" : "maybe";
  return last === "cookie" ? "maybe" : null;
}

function namedSecret(name: string, text: string, label = "credential"): Hit | null {
  if (BARE_REF.test(text)) return null;
  const strength = nameStrength(name);
  const value = literals(text)[0]!;
  if (!strength || value.length < 8 || PLACEHOLDER.test(value) || FILLER.test(value)) return null;
  if (/^\d+$/.test(value) || /^(\/|~\/|\.\/|[A-Za-z]:\\|https?:\/\/)/i.test(value)) return null;
  return strength === "secret" || (/\d/.test(value) && /[a-z]/i.test(value)) ? { label, parts: partsOf(text) } : null;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** These sites put public document IDs in the path that look just like keys. */
const DOCUMENT_HOST = /(^|\.)(google|figma|airtable|notion|miro|github|gitlab|githubusercontent)\.(com|so|site)$/i;

/** Random keys switch between cases and digits far more often than words, versions and file names do. */
function looksGenerated(text: string): boolean {
  if (text.length < 20 || !/^[\w~.=+-]+$/.test(text) || !/[a-z]/.test(text) || !/[A-Z]/.test(text) || !/\d/.test(text)) return false;
  const edges = text.match(/(?<=[a-z])[A-Z]|(?<=[A-Za-z])\d|(?<=\d)[A-Za-z]/g)?.length ?? 0;
  return edges / text.length >= 0.22;
}

const decode = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };

function pathSecrets(host: string, path: string): string[] {
  const segments = path.split("/").filter(Boolean);
  const [documents, make] = [DOCUMENT_HOST.test(host), /(^|\.)make\.com$/i.test(host)];
  return segments.filter((raw, i) => {
    const text = decode(raw);
    if (text.includes(REF) || BARE_REF.test(text) || FILLER.test(text)) return false;
    const before = segments[i - 1] ?? "";
    const keyed = before === "s" || (before === "u" && make) || /^webhooks?$/i.test(before) || nameStrength(before) === "secret";
    if (keyed && text.length >= 16 && /\d/.test(text) && /[a-z]/i.test(text) && (UUID.test(text) || !/^[a-z0-9]+([-_.][a-z0-9]+)+$/.test(text))) return true;
    return !documents && looksGenerated(text);
  });
}

/** Secrets in a URL whose references are already resolved. */
function urlHit(url: string): Hit | null {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#([^]*))?$/i.exec(url);
  if (!m) return matchPattern(url);
  const [, authority, path, query, hash] = m;
  const found: Hit[] = [];
  const known = matchPattern(url);
  if (known) found.push(known);
  const at = authority!.lastIndexOf("@");
  const password = authority!.slice(0, Math.max(at, 0)).split(":").slice(1).join(":");
  if (password && !password.includes(REF) && !BARE_REF.test(password) && !FILLER.test(password)) found.push({ label: "password in URL", parts: [password] });
  for (const pair of `${query ?? ""}&${hash ?? ""}`.split("&")) {
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const hit = namedSecret(decode(pair.slice(0, eq)), decode(pair.slice(eq + 1)), "credential in URL query");
    if (hit) found.push({ label: hit.label, parts: [...hit.parts, ...partsOf(pair.slice(eq + 1))] });
  }
  const host = authority!.slice(at + 1).replace(/:\d+$/, "");
  const inPath = pathSecrets(host, path!);
  if (inPath.length) found.push({ label: "credential in URL path", parts: inPath.flatMap((p) => [p, decode(p)]) });
  return merge(found);
}

/** An email address, or plain words such as "reader" or "x-oauth-basic". A key hardly ever looks like this. */
const PLAIN = /^(?:[^\s@:]+@[\w-]+(?:\.[\w-]+)+|(?:(?:^|[-._ ])(?:[A-Z]?[a-z]{1,15}|[A-Z]{1,15}))*)$/;

/** What cannot be a key beside a filler: an address, a number, and the names and dummies that services document. */
const NOT_KEY = /^(?:[^\s@:]+@[\w-]+(?:\.[\w-]+)+|\d+|username|administrator|anything|x-oauth-(?:basic|token)|x-access-token|x-token-auth|(?:x-)?api[-_]?(?:token|key))$/i;
const mayBeKey = (text: string) => text.length >= 8 && !isFiller(text) && !NOT_KEY.test(text) && !COMMON_WORD.test(text);

/** The two sides of "user:password", or the pieces of a text whose sides cannot be told apart. */
function sidesOf(pair: string): string[] {
  const at = pair.indexOf(":");
  return at === -1 ? pair.split(REF) : [pair.slice(0, at), pair.slice(at + 1)].map((side) => literals(side)[0]!);
}

/** Whether a Basic pair is only a template, such as "<user>:<password>" or "<user:password>". */
function isTemplate(pair: string): boolean {
  const sides = sidesOf(pair);
  return /^(?:<[^<>]*>|\{[^{}]*\}|\[[^[\]]*\])$/.test(pair) || (sides.some((side) => PLACEHOLDER.test(side)) && sides.every((side) => side.length < 2 || PLACEHOLDER.test(side)));
}

/**
 * What to hide of the "user:password" in a Basic header. Only the password when it is clearly the secret. An API key can
 * be the user name, with any password, so otherwise both, after the whole pair, which is what servers are compared by.
 */
function pairParts(pair: string): string[] {
  const at = pair.indexOf(":");
  const [user, password] = [pair.slice(0, Math.max(at, 0)), pair.slice(at + 1)];
  const [name, secret] = [literals(user)[0]!, literals(password)[0]!];
  if (secret.length < 3) return partsOf(name.length < 3 ? pair : user);
  const [plain, short] = [PLAIN.test(name) || isFiller(name), name.length < 8];
  const real = secret.length >= 8 && !isFiller(secret) && !PLAIN.test(secret) && !/^\d+$/.test(secret);
  const parts = (real ? plain || short : plain && short) ? partsOf(password) : [...partsOf(user), ...partsOf(password)];
  return parts.length > 1 ? [pair, ...parts] : parts;
}

/** The "user:password" that a Basic header holds as base64. */
function decodedPair(text: string): string | null {
  if (!/^[\w+/-]+={0,2}$/.test(text)) return null;
  const pair = Buffer.from(text, "base64").toString().trim();
  return pair.includes(":") && !/[\0-\x1f\ufffd]/.test(pair) ? pair : null;
}

let depth = 0;

/** Secrets in the defaults and command substitutions of a value. Substitutions are followed two levels down. */
function hiddenHit({ text, defaults, complete, scripts }: ReturnType<typeof resolve>): Hit | null {
  const inDefaults = [...defaults.map(([name, value]) => namedSecret(name, value)), complete ? null : { label: "credential", parts: [text, UNTOLD] }];
  depth++;
  try {
    return merge([...inDefaults, ...scripts.flatMap((script) => [matchPattern(script), depth > 2 ? null : wordsHit(splitScript(script).commands.flat())])]);
  } finally { depth--; }
}

/** The first secret in a named value, such as an environment variable or header. */
export function findSecret(key: string, value: string): Hit | null {
  const found = resolve(value);
  const { text: v } = found;
  if (!v || v === REF) return hiddenHit(found);
  if (/^(https?|wss?):\/\//i.test(v)) return merge([urlHit(v), hiddenHit(found)]);
  const [token, hidden] = [matchPattern(v), hiddenHit(found)];
  const known = merge([token, hidden]);
  const authorization = /^authorization$/i.test(key) || /^(Bearer|Basic|token)\s+\S{8,}$/i.test(v);
  const basic = authorization && /^Basic\s/i.test(v);
  // One side of a Basic pair says nothing about the other, so both are still read.
  if (known && !basic) return known;

  if (authorization) {
    const secret = v.replace(/^[A-Za-z][\w-]*\s+/, "");
    const literal = literals(secret)[0]!;
    const userOnly = /^Basic\s+[^\s:]+:\0$/i.test(v); // a fixed user name with a referenced password
    // Basic holds "user:password" when a command encodes it, and base64 when it is written out.
    const written = basic ? decodedPair(secret) : null;
    // A filler on one side of a pair does not make the other side one.
    const filler = isFiller(literal) && !(basic && sidesOf(secret).some(mayBeKey));
    const quiet = userOnly || filler || (basic && isTemplate(written ?? secret)) || /^(Bearer|Basic|token)$/i.test(literal) || (secret.includes(REF) && literal.length < 8);
    const parts = written ? [secret, ...pairParts(written)] : basic ? pairParts(secret) : partsOf(secret);
    return merge([token, quiet ? null : { label: "authorization header", parts }, hidden]);
  }
  if (!SECRET_KEY.test(key) || NOT_SECRET_KEY.test(key)) return null;
  const literal = literals(v)[0]!;
  if (literal.length < 8 || PLACEHOLDER.test(literal) || FILLER.test(literal) || /\s/.test(literal)) return null;
  if (/^\d+$/.test(literal) || /^(\/|~\/|\.\/|[A-Za-z]:\\)/.test(literal)) return null;
  return { label: "credential", parts: partsOf(v) };
}

export const classify = (key: string, value: string) => findSecret(key, value)?.label ?? null;

export function findUrlSecret(url: string): Hit | null {
  const found = resolve(url);
  return merge([urlHit(found.text), hiddenHit(found)]);
}

function headerHit(text: string): Hit | null {
  let headers: [string, unknown][] = [];
  if (/^\s*\{\s*"/.test(text)) {
    try { headers = Object.entries(JSON.parse(text) as Record<string, unknown>); } catch {}
  } else {
    const m = /^\s*([\w-]+)\s*[:=]\s*([^]*)$/.exec(text);
    if (m) headers = [[m[1]!, m[2]!]];
  }
  return merge(headers.map(([name, value]) => typeof value !== "string" ? null : (
    findSecret(/^(proxy-)?authorization$/i.test(name) ? "authorization" : "", value) ?? namedSecret(name, resolve(value).text, "credential in header")
  )));
}

function embeddedHit(text: string): Hit | null {
  const found = resolve(text);
  const v = found.text;
  const urls = [...v.matchAll(/\b(?:https?|wss?):\/\/[^\s"'`<>]+/gi)].map(([url]) => urlHit(url));
  return merge([...urls, matchPattern(v), hiddenHit(found)]);
}

function argHit(arg: string, prev: string | undefined): Hit | null {
  if (/\s/.test(arg) && /^(-[a-z]*c|\/[ck])$/i.test(prev ?? ""))
    return merge([wordsHit(prev!.startsWith("/") ? splitCommand(arg) : splitScript(arg).commands.flat()), embeddedHit(arg)]);
  const flag = /^--?([A-Za-z0-9_-]+)$/.exec(prev ?? "")?.[1];
  const header = /^(?:--?(?:[\w-]+-)?headers?=|-H=?)([^]+)$/.exec(arg)?.[1]
    ?? ((flag && /^(H|(.+-)?headers?)$/.test(flag)) || /^(proxy-)?authorization\s*[:=]/i.test(arg) ? arg : null);
  const inHeader = header && headerHit(header);
  const eq = /^(?:--?([A-Za-z0-9_-]+)|([A-Za-z_][A-Za-z0-9_]*))=([^]+)$/.exec(arg);
  const named = eq ? findSecret((eq[1] ?? eq[2])!, eq[3]!) : flag ? findSecret(flag, arg) : null;
  return merge([inHeader || null, named, embeddedHit(eq ? eq[3]! : arg)]);
}

export const findArgSecrets = (args: string[]): { index: number; hit: Hit }[] =>
  args.flatMap((arg, index) => {
    const hit = argHit(arg, args[index - 1]);
    return hit ? [{ index, hit }] : [];
  });

const wordsHit = (words: string[]) => merge(findArgSecrets(words).map(({ hit }) => hit));

/** The secrets of a whole command line as one hit, since they share one place in the config. */
export const findCommandSecret = (text: string) => wordsHit(splitCommand(text));

export const MASK = "••••";

/** Default passwords that are also everyday words in server and package names. */
const COMMON_WORD = /^(postgres|postgresql|mysql|mariadb|mongo|mongodb|redis|rabbitmq|admin|root|guest|user|pass|password|secret|test|example|mcp)$/i;

/**
 * Hides secrets that end up in text built from a config, such as a package name read from the wrong argument.
 * A secret of 8 characters or more is hidden anywhere. A shorter one is hidden inside the given names, so a password
 * like "env" does not blank out the report's own words. When not every secret could be told, all text is hidden.
 */
export function masker(secrets: Iterable<string>, names: Iterable<string>): (text: string) => string {
  const all = new Set(secrets);
  if (all.has(UNTOLD)) return () => MASK;
  const known = [...all].filter((s) => s.length >= 3 && !COMMON_WORD.test(s)).sort((a, b) => b.length - a.length);
  const replaceAll = (text: string, list: string[]) => list.reduce((out, secret) => out.split(secret).join(MASK), text);
  const hidden = [...new Set([...names].flatMap((name) => [name, JSON.stringify(name).slice(1, -1)]))]
    .map((name) => [name, replaceAll(name, known)] as const)
    .filter(([name, safe]) => name !== safe)
    .sort(([a], [b]) => b.length - a.length);
  const long = known.filter((s) => s.length >= 8);
  return (text) => {
    const named = hidden.reduce((out, [name, safe]) => out.split(name).join(safe), text);
    return ALL_PATTERNS.reduce((out, [re]) => out.replace(re, MASK), replaceAll(named, long));
  };
}
