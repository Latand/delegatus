export type ArrivalProof = "claude-echo" | "claude-result" | "claude-input" | "claude-transcript" | "codex-rollout" | "codex-queue" | "delivery-progress";
export type RefusalProof = "rejected" | "journal-fence" | "reservation-fence";

export type OperatorMessageState =
  | { state: "accepted"; wait?: "awaiting-turn" | "recovering-host" | "awaiting-orchestrator" }
  | { state: "confirmed"; proof: ArrivalProof; redirected?: true }
  | { state: "lost"; proof: RefusalProof }
  | { state: "unknown" };

export type OperatorMessageReference =
  | { operationId: string; conversationId?: string; submissionId?: string }
  | { operationId?: undefined; conversationId: string; submissionId: string };

export type OperatorMessage = OperatorMessageReference & OperatorMessageState;

export function parseOperatorState(value: unknown): OperatorMessageState {
  const row = value as Partial<OperatorMessageState> | null;
  if (row?.state === "accepted") return row.wait === "awaiting-orchestrator" || row.wait === "awaiting-turn" || row.wait === "recovering-host"
    ? { state: row.state, wait: row.wait } : { state: row.state };
  if (row?.state === "confirmed" && row.proof
    && ["claude-echo", "claude-result", "claude-input", "claude-transcript", "codex-rollout", "codex-queue", "delivery-progress"].includes(row.proof))
    return { state: row.state, proof: row.proof, ...(row.redirected === true && { redirected: true }) };
  if (row?.state === "lost" && row.proof && ["rejected", "journal-fence", "reservation-fence"].includes(row.proof))
    return { state: row.state, proof: row.proof };
  return { state: "unknown" };
}
