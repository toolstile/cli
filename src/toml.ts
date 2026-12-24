import { parse as parseToml } from "smol-toml";
import { isObject } from "./json.js";

/** The whole lines of a table header, with its key path in `table`, or of one key and its value. Blank and comment lines are left out. */
interface TomlStatement {
  start: number;
  end: number;
  table?: string[];
}

/** The index after the string that opens at `at`. */
function skipString(text: string, at: number): number {
  const quote = text[at]!;
  const long = text.startsWith(quote.repeat(3), at);
  const close = long ? quote.repeat(3) : quote;
  let i = at + close.length;
  while (i < text.length && !text.startsWith(close, i)) i += quote === '"' && text[i] === "\\" ? 2 : 1;
  i += close.length;
  // A multi-line string may end with up to two quotes of its own before the closing three.
  if (long) for (let extra = 0; extra < 2 && text[i] === quote; extra++) i++;
  return i;
}

function keyPath(key: string): string[] {
  const path: string[] = [];
  let node: unknown = parseToml(`${key} = 0`);
  while (isObject(node)) {
    const [name] = Object.keys(node);
    path.push(name!);
    node = node[name!];
  }
  return path;
}

/** Splits a valid TOML document into statements, so brackets inside strings, quoted keys and multi-line values are not taken for headers. */
export function tomlStatements(text: string): TomlStatement[] {
  const out: TomlStatement[] = [];
  const lineEnd = (from: number) => {
    const newline = text.indexOf("\n", from);
    return newline === -1 ? text.length : newline + 1;
  };
  let at = 0;
  while (at < text.length) {
    const start = at;
    while (text[at] === " " || text[at] === "\t") at++;
    if (at >= text.length || text[at] === "#" || text[at] === "\n" || text[at] === "\r") { at = lineEnd(at); continue; }
    if (text[at] === "[") {
      const open = text[at + 1] === "[" ? at + 2 : at + 1;
      let close = open;
      while (close < text.length && text[close] !== "]") close = text[close] === '"' || text[close] === "'" ? skipString(text, close) : close + 1;
      at = lineEnd(close);
      out.push({ start, end: at, table: keyPath(text.slice(open, close)) });
      continue;
    }
    let depth = 0;
    let i = at;
    while (i < text.length && (depth > 0 || text[i] !== "\n")) {
      const c = text[i]!;
      if (c === '"' || c === "'") { i = skipString(text, i); continue; }
      if (c === "#") { i = text.indexOf("\n", i); if (i === -1) i = text.length; continue; }
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") depth--;
      i++;
    }
    at = lineEnd(i);
    out.push({ start, end: at });
  }
  return out;
}
