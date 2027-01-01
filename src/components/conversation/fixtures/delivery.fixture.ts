import { readOutbox } from "../outbox";

// Only this scenario mints submission keys from a fixed sequence.
if (new URLSearchParams(location.search).has("delivered")) {
  let sequence = 0;
  Object.defineProperty(crypto, "randomUUID", {
    configurable: true,
    value: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
  });
}

/** The same host evidence for the conversation and the board seat. The
    admission response and the transcript are independently releasable. */
export function deliveryResponse(url: URL, init: RequestInit | undefined, card: string, engine: string) {
  const outcome = new URLSearchParams(location.search).get("outcome");
  if (url.pathname === "/api/runtime/send" && init?.method === "POST") {
    const { idempotencyKey, text } = JSON.parse(String(init.body));
    const operationId = `operation-${idempotencyKey}`;
    const receipt = {
      operationId, idempotencyKey, conversationId: card, text, kind: "send", revision: 1, at: new Date().toISOString(),
      ...(outcome === "lost" ? { status: "rejected", resend: "safe" }
        : outcome === "unknown" ? { status: "uncertain", resend: "verify-first" } : { status: "queued" }),
    };
    return Response.json({ operationId, receipt }, { status: outcome === "lost" ? 409 : 202 });
  }
  if (url.pathname !== "/api/runtime/delivery-progress") return;
  return Response.json({ operatorMessages: url.searchParams.getAll("submissionId").map((submissionId, index) => {
    const entry = readOutbox(card).find(row => row.id === submissionId);
    return {
      conversationId: card, submissionId, operationId: url.searchParams.getAll("operationId")[index],
      ...(entry?.state === "delivered" ? { state: "confirmed", proof: engine === "claude" ? "claude-input" : "codex-queue" }
        : outcome === "lost" ? { state: "lost", proof: "rejected" }
        : outcome === "unknown" ? { state: "unknown" } : { state: "accepted", wait: "awaiting-turn" }),
    };
  }) });
}
