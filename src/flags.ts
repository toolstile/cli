interface FlagSpec {
  valued?: string[];
  booleans?: string[];
  optional?: string[];
  aliases?: Record<string, string>;
  allowUnknown?: boolean;
  allowEmpty?: boolean;
  allowBooleanValue?: boolean;
  error?: (message: string) => Error;
}

export function parseOptions(argv: string[], spec: FlagSpec): { values: Record<string, string | true>; rest: string[] } {
  const values: Record<string, string | true> = {};
  const rest: string[] = [];
  const fail = spec.error ?? ((message: string) => new Error(message));
  const valued = new Set(spec.valued ?? []);
  const booleans = new Set(spec.booleans ?? []);
  const optional = new Set(spec.optional ?? []);

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const a = spec.aliases?.[raw] ?? raw;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq === -1 ? a : a.slice(0, eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    const name = flag.startsWith("--") ? flag.slice(2) : "";

    if (valued.has(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined || (!spec.allowEmpty && !v) || v.startsWith("-")) throw fail(`${flag} needs a value`);
      values[name] = v;
    } else if (booleans.has(name) && (inline === undefined || spec.allowBooleanValue)) {
      values[name] = true;
    } else if (optional.has(name)) {
      const next = inline ?? argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        values[name] = next;
        if (inline === undefined) i++;
      } else {
        values[name] = true;
      }
    } else if (spec.allowUnknown) {
      rest.push(raw);
    } else {
      throw fail(`Unknown option: ${raw}`);
    }
  }
  return { values, rest };
}
