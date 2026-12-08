type LegacyGateCheckResult = { success: boolean; contentItems: { type: "inputText"; text: string }[] };
export type GateCheckResult = LegacyGateCheckResult
  | { success: true; structuredContent: Record<string, unknown> }
  | { success: false; errorMessage: string };

export function gateCheckResultForRequest(params: Record<string, unknown>, result: LegacyGateCheckResult): GateCheckResult {
  if (params.supportedResultFormat !== "structuredContent") return result;
  const text = result.contentItems[0]!.text;
  return result.success ? { success: true, structuredContent: JSON.parse(text) } : { success: false, errorMessage: text };
}

export function validGateCheckResult(result: GateCheckResult): boolean {
  if (!result || Object.keys(result).length !== 2 || typeof result.success !== "boolean") return false;
  const bounded = (text: unknown) => typeof text === "string" && text.length <= 131_072;
  if ("structuredContent" in result) {
    const content = result.structuredContent;
    return result.success && !!content && typeof content === "object" && !Array.isArray(content)
      && bounded(JSON.stringify(content));
  }
  if ("errorMessage" in result) return !result.success && bounded(result.errorMessage);
  return Array.isArray(result.contentItems) && result.contentItems.length === 1
    && result.contentItems.every(item => !!item && item.type === "inputText" && bounded(item.text));
}
