import type { Pipeline, PipelineStage } from "./types";

/**
 * Whether the operator, and not an agent or a team member, set the account a
 * stage is pinned to. The operator's account reserve does not refuse an
 * account the operator pinned (docs/design/account-reserve.md).
 *
 * The answer is read from the lane's own records: the edit that added the
 * stage, every override that set or cleared its account and every committed
 * runtime switch that pinned an account. The newest of them decides by its
 * actor. With none, the pin came with the lane: it is the operator's only
 * when the operator created the lane without a creator conversation.
 * A member's lane is never the operator's. A record that disagrees with the
 * pin answers no, so an unproven pin is refused rather than exempted.
 */
export function stageAccountPinnedByOperator(pipeline: Pick<Pipeline, "workspace" | "graphEdits" | "runs" | "srcConversationId" | "srcPath">,
  stage: Pick<PipelineStage, "id">, account: string | null | undefined): boolean {
  const pin = account?.trim();
  if (!pin || pipeline.workspace) return false;
  const records: { at: number; account: string | null; operator: boolean }[] = [];
  for (const edit of pipeline.graphEdits ?? []) {
    if (edit.stageId !== stage.id) continue;
    const operator = edit.actor.kind === "operator";
    // A stage added to a running lane came with its pin from that edit's actor.
    if (edit.action === "add-stage") records.push({ at: Date.parse(edit.at), account: pin, operator });
    else if (edit.action === "override-stage" && Object.hasOwn(edit, "accountOverride")) {
      records.push({ at: Date.parse(edit.at), account: edit.accountOverride?.trim() || null, operator });
    }
  }
  for (const attempt of pipeline.runs.find(run => run.stageId === stage.id)?.attempts ?? []) {
    for (const item of attempt.runtimeSwitches ?? []) {
      if (item.phase !== "committed" || item.turbo || !item.to.accountPinned) continue;
      records.push({ at: Date.parse(item.requestedAt), account: item.to.accountId?.trim() || null, operator: item.actor.kind === "operator" });
    }
  }
  const latest = records.filter(record => Number.isFinite(record.at)).sort((a, b) => a.at - b.at).at(-1);
  if (latest) return latest.account === pin && latest.operator;
  return !pipeline.srcConversationId && !pipeline.srcPath;
}
