export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const jsonIndent = (text: string) => text.match(/\n([ \t]+)"/)?.[1] ?? "  ";

/** Text that is equal for two parsed configs when they hold the same values, in any key order. */
export const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) =>
    isObject(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
