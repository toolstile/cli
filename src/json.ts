export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const jsonIndent = (text: string) => text.match(/\n([ \t]+)"/)?.[1] ?? "  ";
