/**
 * Zero-dependency .env loader for the Brain Gateway process entry.
 *
 * Lookup order (first existing file wins, only one file is loaded):
 *   1. $GUARDKO_ENV_FILE (explicit path, if set)
 *   2. <cwd>/.env
 *   3. <repo root>/.env  (three levels up from this module's dist dir)
 *
 * Rules:
 *   - Never overrides a variable already present in the real
 *     environment (even if set to ""), so systemd EnvironmentFile=,
 *     Docker env_file / -e, and shell exports always win.
 *   - Supports blank lines, `#` comment lines, an optional `export `
 *     prefix, single-quoted (literal) and double-quoted values
 *     (with \n \r \t \\ \" escapes), unquoted values with a trailing
 *     ` # comment`, CRLF line endings, and a leading BOM.
 *   - Malformed lines are skipped silently. Values are never logged;
 *     the result carries only the file path and the applied key names.
 *   - A missing/unreadable file is not an error: real deployments
 *     inject env directly and may have no .env at all.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface LoadDotEnvOptions {
  /** Environment to populate. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Working directory checked first for .env. Defaults to process.cwd(). */
  cwd?: string;
  /** Repo root checked second for .env. Defaults to this module's repo. */
  repoRoot?: string;
}

export interface LoadDotEnvResult {
  /** Absolute path of the file loaded, or null when none was found. */
  path: string | null;
  /** Names of variables actually applied (never values). */
  applied: string[];
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/** Parse .env file content into key/value pairs. Later keys win. */
export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = content.replace(/^\uFEFF/, "");
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trimStart() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!KEY_RE.test(key)) continue;
    out[key] = parseValue(body.slice(eq + 1).trim());
  }
  return out;
}

function parseValue(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/g, (_m, ch: string) => {
      switch (ch) {
        case "n": return "\n";
        case "r": return "\r";
        case "t": return "\t";
        default: return ch; // \\, \", and anything else: literal char
      }
    });
  }
  // Unquoted: a ` #` sequence starts a trailing comment.
  const comment = value.search(/\s#/);
  return (comment === -1 ? value : value.slice(0, comment)).trim();
}

function defaultRepoRoot(): string {
  // dist/envFile.js -> services/brain-gateway -> services -> repo root
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

/**
 * Load the first .env found (see lookup order above) into `env`
 * without overriding variables that are already set.
 */
export function loadDotEnv(options: LoadDotEnvOptions = {}): LoadDotEnvResult {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const explicit = env.GUARDKO_ENV_FILE?.trim();
  const candidates = explicit
    ? [resolve(cwd, explicit)]
    : [join(cwd, ".env"), join(repoRoot, ".env")];

  for (const path of candidates) {
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      continue; // missing/unreadable: try next candidate, never fatal
    }
    const parsed = parseDotEnv(content);
    const applied: string[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (!(key in env)) {
        env[key] = value;
        applied.push(key);
      }
    }
    return { path, applied };
  }
  return { path: null, applied: [] };
}
