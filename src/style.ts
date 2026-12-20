import type { Severity } from "./types.js";

export interface Style {
  bold(s: string): string;
  dim(s: string): string;
  sev(sev: Severity, s: string): string;
  grade(grade: string, s: string): string;
}

export function style(color: boolean): Style {
  const wrap = (open: number, close: number) => (s: string) => (color ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  const [red, yellow, blue, green, dim] = [wrap(31, 39), wrap(33, 39), wrap(34, 39), wrap(32, 39), wrap(2, 22)];
  return {
    bold: wrap(1, 22),
    dim,
    sev: (sev, s) => (sev === "high" ? red(s) : sev === "medium" ? yellow(s) : sev === "low" ? blue(s) : dim(s)),
    grade: (g, s) => (g === "A" || g === "B" ? green(s) : g === "C" ? yellow(s) : red(s)),
  };
}
