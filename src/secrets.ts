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
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, "JWT"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@/i, "password in connection string"],
];

const SECRET_KEY =
  /(token|secret|passw(or)?d|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|auth|bearer|session|cookie|\bpat\b|_pat$|^pat_|(^|[_-])key$)/i;
const NOT_SECRET_KEY =
  /(url|uri|endpoint|host|port|path|file|dir|type|mode|enabled|header|name|user(name)?|id|region|scope|scopes|method|env_var|_var|public[_-]?key)$/i;
const PLACEHOLDER =
  /^(<.*>|\{.*\}|\[.*\]|x{4,}|\*{3,}|\.{3,}|your[-_ ].*|change[-_ ]?me|todo|placeholder|example|redacted|none|null|undefined|true|false|test|secret|token)$/i;
const FILLER = /x{8,}|\*{4,}|\.{3}|<[^>]*>|\byour[-_]/i;

export interface Hit { label: string; parts: string[]; }

/** Stands in for a variable reference, so the text around it can be checked on its own. */
const REF = "\0";
const BARE_REF = /^([A-Za-z][\w-]*\s+)?(?:\$(?:env:)?[A-Za-z_]\w*|%[A-Za-z_]\w*%)$/;

/** The value with each variable reference replaced by its default, or by REF when it has none. */
function resolve(value: string): { text: string; defaults: [name: string, value: string][] } {
  const defaults: [string, string][] = [];
  let text = value.trim().replace(/(?<!\$)\{(?:env|file):[^{}]+\}/g, REF);
  for (let before = ""; before !== text; ) {
    before = text;
    text = text.replace(/\$\{([^{}]*)\}/g, (_all, inner: string) => {
      const m = /^(?:env:)?([A-Za-z_]\w*):[-=]([^]*)$/.exec(inner);
      if (!m) return REF;
      defaults.push([m[1]!, m[2]!]);
      return m[2]!;
    });
  }
  return { text: text.replace(BARE_REF, `$1${REF}`), defaults };
}

export const resolved = (value: string) => resolve(value).text;
export const hasReference = (value: string) => value.trim() !== resolved(value);

const longest = (text: string) => text.split(REF).reduce((a, b) => (b.length > a.length ? b : a), "");

function matchPattern(value: string): Hit | null {
  for (const [re, label] of PATTERNS) {
    const m = re.exec(value);
    if (!m) continue;
    const part = m[1] ?? m[0];
    if (!part.includes(REF) && !FILLER.test(part)) return { label, parts: [part] };
  }
  return null;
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

function namedSecret(name: string, text: string): string | null {
  const strength = nameStrength(name);
  const value = longest(text);
  if (!strength || value.length < 8 || PLACEHOLDER.test(value) || FILLER.test(value)) return null;
  if (/^\d+$/.test(value) || /^(\/|~\/|\.\/|[A-Za-z]:\\|https?:\/\/)/i.test(value)) return null;
  return strength === "secret" || (/\d/.test(value) && /[a-z]/i.test(value)) ? value : null;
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
  return segments.filter((raw, i) => {
    const text = decode(raw);
    if (text.includes(REF) || FILLER.test(text)) return false;
    const before = segments[i - 1] ?? "";
    const keyed = before === "s" || (before === "u" && /(^|\.)make\.com$/i.test(host)) || /^webhooks?$/i.test(before) || nameStrength(before) === "secret";
    if (keyed && text.length >= 16 && /\d/.test(text) && /[a-z]/i.test(text) && (UUID.test(text) || !/^[a-z0-9]+([-_.][a-z0-9]+)+$/.test(text))) return true;
    return !DOCUMENT_HOST.test(host) && looksGenerated(text);
  });
}

/** Secrets in a URL whose references are already resolved. */
function urlHit(url: string): Hit | null {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(url);
  if (!m) return matchPattern(url);
  const [, authority, path, query, hash] = m;
  const found: Hit[] = [];
  const known = matchPattern(url);
  if (known) found.push(known);
  const at = authority!.lastIndexOf("@");
  const password = authority!.slice(0, Math.max(at, 0)).split(":").slice(1).join(":");
  if (password && !password.includes(REF) && !FILLER.test(password)) found.push({ label: "password in URL", parts: [password] });
  for (const pair of `${query ?? ""}&${hash ?? ""}`.split("&")) {
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const secret = namedSecret(decode(pair.slice(0, eq)), decode(pair.slice(eq + 1)));
    if (secret) found.push({ label: "credential in URL query", parts: [secret, pair.slice(eq + 1)] });
  }
  const host = authority!.slice(at + 1).replace(/:\d+$/, "");
  const inPath = pathSecrets(host, path!);
  if (inPath.length) found.push({ label: "credential in URL path", parts: inPath.flatMap((p) => [p, decode(p)]) });
  return found.length ? { label: found[0]!.label, parts: [...new Set(found.flatMap((f) => f.parts))] } : null;
}

const defaultHit = (defaults: [string, string][]): Hit | null => {
  for (const [name, value] of defaults) {
    const secret = namedSecret(name, value);
    if (secret) return { label: "credential", parts: [secret] };
  }
  return null;
};

/** The first secret in a named value, such as an environment variable or header. */
export function findSecret(key: string, value: string): Hit | null {
  const { text: v, defaults } = resolve(value);
  if (!v || v === REF) return null;
  if (/^(https?|wss?):\/\//i.test(v)) return urlHit(v) ?? defaultHit(defaults);
  const known = matchPattern(v) ?? defaultHit(defaults);
  if (known) return known;

  if (/^authorization$/i.test(key) || /^(Bearer|Basic|token)\s+\S{8,}$/i.test(v)) {
    const secret = v.replace(/^[A-Za-z][\w-]*\s+/, "");
    const literal = longest(secret);
    const quiet = PLACEHOLDER.test(literal) || FILLER.test(literal) || /^(Bearer|Basic|token)$/i.test(literal) || (secret.includes(REF) && literal.length < 8);
    return quiet ? null : { label: "authorization header", parts: [literal] };
  }
  if (!SECRET_KEY.test(key) || NOT_SECRET_KEY.test(key)) return null;
  const literal = longest(v);
  if (literal.length < 8 || PLACEHOLDER.test(literal) || FILLER.test(literal) || /\s/.test(literal)) return null;
  if (/^\d+$/.test(literal) || /^(\/|~\/|\.\/|[A-Za-z]:\\)/.test(literal)) return null;
  return { label: "credential", parts: [literal] };
}

export const classify = (key: string, value: string) => findSecret(key, value)?.label ?? null;

export function findUrlSecret(url: string): Hit | null {
  const { text, defaults } = resolve(url);
  return urlHit(text) ?? defaultHit(defaults);
}

function headerHit(text: string): Hit | null {
  let headers: [string, unknown][] = [];
  if (/^\s*\{\s*"/.test(text)) {
    try { headers = Object.entries(JSON.parse(text) as Record<string, unknown>); } catch {}
  } else {
    const m = /^\s*([\w-]+)\s*[:=]\s*([^]*)$/.exec(text);
    if (m) headers = [[m[1]!, m[2]!]];
  }
  for (const [name, value] of headers) {
    if (typeof value !== "string") continue;
    const hit = findSecret(/^(proxy-)?authorization$/i.test(name) ? "authorization" : "", value);
    if (hit) return hit;
    const secret = namedSecret(name, resolve(value).text);
    if (secret) return { label: "credential in header", parts: [secret] };
  }
  return null;
}

function embeddedHit(text: string): Hit | null {
  const { text: v, defaults } = resolve(text);
  for (const [url] of v.matchAll(/\b(?:https?|wss?):\/\/[^\s"'`<>]+/gi)) {
    const hit = urlHit(url);
    if (hit) return hit;
  }
  return matchPattern(v) ?? defaultHit(defaults);
}

function argHit(arg: string, prev: string | undefined): Hit | null {
  if (/\s/.test(arg) && /^(-[a-z]*c|\/[ck])$/i.test(prev ?? "")) return findCommandSecret(arg) ?? embeddedHit(arg);
  const flag = /^--?([A-Za-z0-9_-]+)$/.exec(prev ?? "")?.[1];
  const header = /^(?:--?(?:[\w-]+-)?headers?=|-H=?)([^]+)$/.exec(arg)?.[1]
    ?? ((flag && /^(H|(.+-)?headers?)$/.test(flag)) || /^(proxy-)?authorization\s*[:=]/i.test(arg) ? arg : null);
  const inHeader = header && headerHit(header);
  if (inHeader) return inHeader;
  const eq = /^(?:--?([A-Za-z0-9_-]+)|([A-Za-z_][A-Za-z0-9_]*))=([^]+)$/.exec(arg);
  const named = eq ? findSecret((eq[1] ?? eq[2])!, eq[3]!) : flag ? findSecret(flag, arg) : null;
  return named ?? embeddedHit(eq ? eq[3]! : arg);
}

export const findArgSecrets = (args: string[]): { index: number; hit: Hit }[] =>
  args.flatMap((arg, index) => {
    const hit = argHit(arg, args[index - 1]);
    return hit ? [{ index, hit }] : [];
  });

/** Splits a command line on spaces outside quotes. */
export const splitCommand = (text: string) =>
  (text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));

/** The secrets of a whole command line as one hit, since they share one place in the config. */
export function findCommandSecret(text: string): Hit | null {
  const hits = findArgSecrets(splitCommand(text)).map(({ hit }) => hit);
  return hits.length ? { label: hits[0]!.label, parts: [...new Set(hits.flatMap((hit) => hit.parts))] } : null;
}

export const MASK = "••••";

/** Default passwords that are also everyday words in server and package names. */
const COMMON_WORD = /^(postgres|postgresql|mysql|mariadb|mongo|mongodb|redis|rabbitmq|admin|root|guest|user|pass|password|secret|test|example|mcp)$/i;

/** Hides secrets that end up in text built from a config, such as a package name read from the wrong argument. */
export function masker(secrets: Iterable<string>): (text: string) => string {
  const known = [...new Set(secrets)].filter((s) => s.length >= 3 && !COMMON_WORD.test(s)).sort((a, b) => b.length - a.length);
  const exact = known.map((s) => {
    const literal = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(s.length < 8 ? `(?<!\\w)${literal}(?!\\w)` : literal, "g");
  });
  const patterns = PATTERNS.map(([re]) => new RegExp(re.source, `${re.flags}g`));
  return (text) => [...exact, ...patterns].reduce((out, re) => out.replace(re, MASK), text);
}
