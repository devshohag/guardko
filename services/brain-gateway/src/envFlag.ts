/**
 * Strict boolean env flag: 1/true -> true, 0/false -> false, unset/empty
 * -> undefined. A typo ("yes", "on", "2") fails fast instead of silently
 * running the opposite mode from what the operator believed.
 */
export function strictEnvFlag(
  env: NodeJS.ProcessEnv,
  name: string,
): boolean | undefined {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new Error(`${name} must be 1/true/0/false or unset, got ${JSON.stringify(value)}`);
}
