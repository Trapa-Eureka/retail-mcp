/**
 * The `.env` line format, shared by the loader (`src/adapters/loadEnvFile.ts`) and onboarding.
 * Parsed here rather than with Node's `util.parseEnv`, which needs Node 20.12+ and cuts unquoted
 * values at any `#` — folder paths such as `Store #2` must survive.
 */

/**
 * `KEY=value` per line, optional `export ` prefix. A quoted value is taken literally between the
 * quotes; in an unquoted one, `#` starts a comment only after whitespace. Empty values are left
 * out: `.env.example` ships many `KEY=` lines, and they must behave like unset variables.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match) continue;
    const raw = match[2]!.trim();
    const quoted = /^(["'`])(.*?)\1(?:\s+#.*)?$/.exec(raw);
    const value = quoted ? quoted[2]! : raw.replace(/(^|\s+)#.*$/, "");
    if (value !== "") result[match[1]!] = value;
  }
  return result;
}

/** Writes a value so that `parseEnvFile` reads it back unchanged. Quotes only when needed. */
export function formatEnvValue(value: string): string {
  if (parseEnvFile(`K=${value}`)["K"] === value) return value;
  const quote = [`"`, `'`, "`"].find((q) => !value.includes(q)) ?? `"`;
  return `${quote}${value}${quote}`;
}
