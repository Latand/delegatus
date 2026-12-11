/** Preserve inherited command-scoped configuration when adding a Git override. */
export function appendGitConfigOverride(env: Record<string, string | undefined>, key: string, value: string): boolean {
  const count = Number(env.GIT_CONFIG_COUNT ?? "0");
  if (!Number.isInteger(count) || count < 0 || count > 64) return false;
  env.GIT_CONFIG_COUNT = String(count + 1);
  env[`GIT_CONFIG_KEY_${count}`] = key;
  env[`GIT_CONFIG_VALUE_${count}`] = value;
  return true;
}
