/** Splits command lines on quotes and backslashes. It is not a full shell parser; it says when a script needs one. */

const QUOTED_ESCAPE = /["\\$`]/;

/** The index after the $(...) or `...` that opens at `at`, or -1 when nothing closes it. */
function substitutionEnd(text: string, at: number): number {
  if (text[at] === "`") {
    for (let i = at + 1; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === "`") return i + 1;
    }
    return -1;
  }
  let depth = 0;
  let quote = "";
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && quote !== "'") i++;
    else if (quote) quote = c === quote ? "" : quote;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && !--depth) return i + 1;
  }
  return -1;
}

const opens = (text: string, i: number) => text[i] === "`" || (text[i] === "$" && text[i + 1] === "(");

/** Replaces each outermost command substitution with what `replace` returns for the commands in it. */
export function replaceSubstitutions(text: string, replace: (script: string, whole: string) => string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const end = opens(text, i) ? substitutionEnd(text, i) : 0;
    if (end === -1) return out + text.slice(i);
    if (end) {
      out += replace(text.slice(text[i] === "`" ? i + 1 : i + 2, end - 1), text.slice(i, end));
      i = end - 1;
    } else out += text[i];
  }
  return out;
}

function split(text: string, script: boolean): { commands: string[][]; certain: boolean } {
  const commands: string[][] = [[]];
  let word: string | null = null;
  let certain = true;
  let target = false; // the next word is where a redirect goes
  const endWord = () => {
    if (word === null) return;
    // What a variable holds, or what eval runs, is not known here.
    if (/^\$(\w+|[@*#?!-]|\{[^{}]*\})$|^eval$/.test(word)) certain = false;
    if (!target) commands.at(-1)!.push(word);
    target = false;
    word = null;
  };
  const endCommand = () => { endWord(); target = false; if (commands.at(-1)!.length) commands.push([]); };
  const add = (part: string) => { word = (word ?? "") + part; };
  let unclosed = ""; // a quote that was never closed, so later ones of its kind are left out without searching again
  let open = false; // a substitution was never closed, so later ones are not searched for either
  const substitution = (at: number) => {
    if (open || !opens(text, at)) return 0;
    certain = false;
    const end = substitutionEnd(text, at);
    open = end === -1;
    return open ? 0 : end;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1] ?? "";
    const inner = substitution(i);
    if (inner) { add(text.slice(i, inner)); i = inner - 1; continue; }
    if (c === unclosed) continue;
    if (c === "'" || c === '"') {
      let end = i + 1;
      let part = "";
      while (end < text.length && text[end] !== c) {
        const escaped = text[end + 1] ?? "";
        const inner = c === '"' ? substitution(end) : 0;
        if (inner) { part += text.slice(end, inner); end = inner; continue; }
        if (c === '"' && text[end] === "\\" && (script ? QUOTED_ESCAPE.test(escaped) || escaped === "\n" : escaped === '"')) {
          if (escaped !== "\n") part += escaped;
          end += 2;
        } else part += text[end++];
      }
      if (end >= text.length) { certain = false; unclosed = c; continue; }
      if (text[i - 1] === "$") certain = false;
      add(part);
      i = end;
    } else if (c === "\\" && (script || /[\s"']/.test(next))) {
      if (!script || next !== "\n") add(next);
      i++;
    } else if (/\s/.test(c)) {
      if (script && c === "\n") endCommand(); else endWord();
    } else if (!script) add(c);
    else if (c === "$" && next === "{") {
      let depth = 0;
      let end = i + 1;
      do { if (text[end] === "{") depth++; else if (text[end] === "}") depth--; end++; } while (depth && end < text.length);
      if (depth) certain = false;
      add(text.slice(i, end));
      i = end - 1;
    } else if (c === "#" && word === null) {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (/[<>]/.test(c)) {
      if (/^\d+$/.test(word ?? "")) word = null;
      endWord();
      const operator = /^[<>]+[&|]?/.exec(text.slice(i))![0];
      if (operator.startsWith("<<")) certain = false;
      target = true;
      i += operator.length - 1;
    } else if (c === "&" && next === ">") endWord();
    else if (/[;&|()`]/.test(c)) {
      if (c === "`" || (c === "(" && /[$<>]/.test(text[i - 1] ?? ""))) certain = false;
      endCommand();
    } else add(c);
  }
  endCommand();
  return { commands: commands.filter((words) => words.length), certain };
}

/** The words of one command line. Backslashes are kept unless they escape a space or a quote, so Windows paths survive. */
export const splitCommand = (text: string): string[] => split(text, false).commands.flat();

/** The commands of a shell script. `certain` is false when quotes are left open or the shell would expand something first. */
export const splitScript = (text: string) => split(text, true);

/** A script without its quotes and backslashes, for looking through one that cannot be split with certainty. */
export const unquoted = (text: string) => text.replace(/\\\n/g, " ").replace(/["'\\]/g, "");
