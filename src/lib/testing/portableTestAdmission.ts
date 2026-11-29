/** Portable runners retain identity-safe cleanup, with an explicit discovery
 * limit. The inherited marker keeps nested runners from repeating the warning.
 */
export function admitPortableTestRunner(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.error,
): void {
  if (env.LLV_PORTABLE_TEST_WARNING_SHOWN === "1") return;
  warn(`owned test runner: portable cleanup on ${platform} is best effort; a detached descendant can escape between guardian polls`);
  env.LLV_PORTABLE_TEST_WARNING_SHOWN = "1";
}

/** Keep the portable child guardian alive through its owner's configured
 * command bound, then leave time for the owner to write its final ledger. */
export function portableTestGuardianTimeoutMs(
  configuredTimeout: string | undefined,
  defaultTimeoutMs = 15 * 60_000,
  cleanupMarginMs = 30_000,
): number {
  const parsed = configuredTimeout === undefined ? defaultTimeoutMs : Number(configuredTimeout);
  const ownerTimeoutMs = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : defaultTimeoutMs;
  return ownerTimeoutMs + cleanupMarginMs;
}
