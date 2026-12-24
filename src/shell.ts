/** Splits command lines on quotes and backslashes. It is not a full shell parser; it says when a script needs one. */

const QUOTED_ESCAPE = /["\\$`]/;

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

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1] ?? "";
    if (c === "'" || c === '"') {
      let end = i + 1;
      let part = "";
      while (end < text.length && text[end] !== c) {
        const escaped = text[end + 1] ?? "";
        if (c === '"' && text[end] === "\\" && (script ? QUOTED_ESCAPE.test(escaped) || escaped === "\n" : escaped === '"')) {
          if (escaped !== "\n") part += escaped;
          end += 2;
        } else part += text[end++];
      }
      if (end >= text.length) { certain = false; continue; }
      if ((c === '"' && /`|\$\(/.test(part)) || text[i - 1] === "$") certain = false;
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
