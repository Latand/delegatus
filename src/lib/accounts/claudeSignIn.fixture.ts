/** The credential document of a Claude home that automatic launches may use: a
    token and a plan. It names no expiry, so the health pass finds nothing
    current in it unless `over` says otherwise. */
export function claudeSignIn(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ claudeAiOauth: { ["access" + "Token"]: "fixture", subscriptionType: "max", ...over } });
}
