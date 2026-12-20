import { parse as parseJsoncRaw, type ParseError } from "jsonc-parser";
import { parse as parseToml, TomlError } from "smol-toml";

/** Fixed-text parse error with position only; never quotes file contents. */
export class ConfigParseError extends Error {
  constructor(
    readonly format: "JSON" | "TOML",
    readonly line?: number,
    readonly column?: number,
  ) {
    super(`invalid ${format}${line ? ` at line ${line}${column ? `, column ${column}` : ""}` : ""}`);
    this.name = "ConfigParseError";
  }
}

function lineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, Math.min(Math.max(offset, 0), text.length));
  return { line: before.split("\n").length, column: offset - before.lastIndexOf("\n") };
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const jsonIndent = (text: string) => text.match(/\n([ \t]+)"/)?.[1] ?? "  ";

function parseJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const data: unknown = parseJsoncRaw(text, errors, { allowTrailingComma: true });
  if (errors.length) {
    const { line, column } = lineColumn(text, errors[0]!.offset);
    throw new ConfigParseError("JSON", line, column);
  }
  return data;
}

export function parseConfig(path: string, text: string): unknown {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (path.endsWith(".toml")) {
    try { return parseToml(body); }
    catch (error) {
      throw error instanceof TomlError ? new ConfigParseError("TOML", error.line, error.column) : new ConfigParseError("TOML");
    }
  }
  return body.trim() === "" ? {} : parseJsonc(body);
}
