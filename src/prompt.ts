import { emitKeypressEvents } from "node:readline";

export interface Choice {
  label: string;
  hint?: string;
  checked: boolean;
}

export type PromptInput = NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => void };
export type PromptOutput = NodeJS.WritableStream & { isTTY?: boolean; columns?: number; rows?: number };

const fitStart = (text: string, width: number) =>
  text.length <= width ? text : width < 2 ? "" : `…${text.slice(text.length - width + 1)}`;
const fitEnd = (text: string, width: number) =>
  text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;

export function checklist(
  title: string,
  choices: Choice[],
  input: PromptInput,
  output: PromptOutput,
  options: { single?: boolean } = {},
): Promise<boolean[] | null> {
  const state = choices.map((c) => c.checked);
  let cursor = Math.max(0, options.single ? state.indexOf(true) : 0);
  let drawn = 0;
  let top = 0;
  const help = options.single ? "↑/↓ move · enter select · esc cancel" : "↑/↓ move · space toggle · a all · enter save · esc cancel";
  const render = () => {
    if (drawn) output.write(`\x1b[${drawn}A\x1b[0J`);
    const width = Math.max(20, (output.columns || 80) - 2);
    const room = Math.max(1, (output.rows || 24) - 3);
    if (cursor < top) top = cursor;
    if (cursor >= top + room) top = cursor - room + 1;
    top = Math.min(top, Math.max(0, choices.length - room));
    const shown = choices.slice(top, top + room);
    const position = shown.length < choices.length ? ` (${top + 1}–${top + shown.length} of ${choices.length})` : "";
    const lines = [
      fitEnd(title + position, width),
      ...shown.map((c, j) => {
        const i = top + j;
        const mark = options.single ? (i === cursor ? "●" : "○") : state[i] ? "◉" : "○";
        const text = fitEnd(`${i === cursor ? "›" : " "} ${mark} ${c.label}`, width);
        const hintRoom = width - text.length - 2;
        return `${text}${c.hint && hintRoom >= 8 ? `  \x1b[2m${fitStart(c.hint, hintRoom)}\x1b[22m` : ""}`;
      }),
      `\x1b[2m${fitEnd(help, width)}\x1b[22m`,
    ];
    output.write(`${lines.join("\n")}\n`);
    drawn = lines.length;
  };
  return new Promise((resolve) => {
    emitKeypressEvents(input);
    const raw = input.isRaw ?? false;
    input.setRawMode?.(true);
    input.resume();
    output.write("\x1b[?25l");
    const finish = (value: boolean[] | null) => {
      input.off("keypress", onKey);
      input.setRawMode?.(raw);
      input.pause();
      output.write("\x1b[?25h");
      resolve(value);
    };
    const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
      if ((key.ctrl && key.name === "c") || key.name === "escape") return finish(null);
      if (key.name === "up" || text === "k") cursor = (cursor - 1 + choices.length) % choices.length;
      else if (key.name === "down" || text === "j") cursor = (cursor + 1) % choices.length;
      else if (!options.single && (key.name === "space" || text === " ")) state[cursor] = !state[cursor];
      else if (!options.single && text === "a") state.fill(!state.every(Boolean));
      else if (key.name === "return" || key.name === "enter")
        return finish(options.single ? choices.map((_, i) => i === cursor) : state);
      render();
    };
    input.on("keypress", onKey);
    render();
  });
}
