/**
 * Loads `.env` from the run folder into `process.env` — onboarding writes it there and the README
 * tells users to just `cd` and run a command. Call it only from a CLI entry point (inside the
 * `isMainModule` block), never on import, so tests can't pick up a developer's `.env`.
 */
import { readFileSync } from "node:fs";
import { parseEnvFile } from "../core/envFile.js";

export interface LoadEnvOptions {
  /** Ignore a file that doesn't set this key — it is not ours. */
  onlyWithKey?: string;
}

/**
 * Variables already set in the environment (shell, cron, MCP client config) win over the file.
 * A directory named `.env` (a Python virtualenv, for example) counts as no file.
 */
export function loadEnvFile(
  envPath = ".env",
  env: NodeJS.ProcessEnv = process.env,
  options: LoadEnvOptions = {},
): void {
  let content: string;
  try {
    content = readFileSync(envPath, "utf8");
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "unknown error";
    if (code === "ENOENT" || code === "EISDIR") return;
    throw new Error(
      `Could not read ${envPath} in ${process.cwd()} (${code}). Make it a regular file that the ` +
        "current user can read, or remove it and set the variables in the environment.",
      { cause: err },
    );
  }
  const values = parseEnvFile(content);
  if (options.onlyWithKey !== undefined && !(options.onlyWithKey in values)) return;
  for (const [key, value] of Object.entries(values)) {
    env[key] ??= value;
  }
}

/** CLI entry: load `.env`, then run. A load failure is reported like any other startup error. */
export async function runCli(
  main: () => Promise<void>,
  options: LoadEnvOptions = {},
): Promise<void> {
  loadEnvFile(".env", process.env, options);
  await main();
}
