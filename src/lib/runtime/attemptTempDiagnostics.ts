/** A partial safety observation is deferred, never permission to remove. */
export class AttemptTempBudgetDeferred extends Error {
  constructor(reason = "checkout link inventory exceeded its tick budget") { super(`attempt temp deferred: ${reason}`); }
}

/** The cleanup namespace refused before it changed anything, for this reason. */
export const namespaceHeld = (code: string, detail = "") => new AttemptTempBudgetDeferred(`namespace held: ${code}${detail && `: ${detail}`}`);
export const namespaceHold = (detail: string) => /namespace held: ([a-z_]+)/.exec(detail)?.[1] ?? null;
export const namespaceHoldDetail = (detail: string) => /namespace held: [a-z_]+: ([^]*)/.exec(detail)?.[1] ?? "";
/** Why a tree stays, and what a person can do about it where that helps. */
const HOLD_REASONS: Record<string, string> = {
  keep_marker: "a .delegatus-keep marker inside protects the tree; delete the marker once the data is not needed",
  git_boundary: "a Git checkout or a pointer to one lies inside; move or remove it by hand",
  protection_marker_limit: "too many Git markers to judge; remove the directory by hand",
  mount_boundary: "a mount lies inside the tree; unmount it",
  recently_touched: "container-owned data changed within three hours",
  protection_changed: "the container-owned part changed after it was proven",
  namespace_directory_limit: "more than 100000 directories to judge; remove the directory by hand",
  namespace_proof_failed: "the cleanup container could not read every entry; check the disk and the container engine",
  linked_evidence_hold: "a report links a picture inside the tree",
  container_mount_reference: "a running container mounts the tree; stop or remove that container",
  container_inventory_unknown: "the running containers could not be listed whole; check the container engine",
  not_released: "container-owned data whose attempt never recorded its release; check that nothing uses the directory and remove it by hand",
  root_binding_unproven: "nothing proves that this installation created the directory for this launch; remove it by hand",
  outside_installation: "nothing proves that this installation created the directory; check whose it is before removing it by hand",
  root_binding_mismatch: "another installation or launch created the directory",
  root_unreadable: "the directory is closed to this user, so nothing in it can be judged; open it with chmod u+rwx",
  unreadable_unreleased: "this user cannot read or empty a directory inside, and the attempt never recorded its release; open it with chmod u+rwx, or check that nothing uses the tree and remove it by hand",
  namespace_tree_hold: "the cleanup container could not judge the tree",
};
export const treeHoldReason = (code: string, detail = "") => {
  const reason = HOLD_REASONS[code] ?? code.replaceAll("_", " ");
  // A refusal inside the handoff brings the whole sentence already.
  return !detail ? reason : detail.startsWith(reason) ? detail : `${reason} (${detail})`;
};

/** The generic trash sweeper returns error strings. Decode our diagnostic prefix
 * here so its callers and direct root visits report the same stable codes. */
export function attemptTempDeferralCode(detail: string, deadline: "tick_budget" | "root_budget") {
  const reason = detail.split("attempt temp deferred: ").at(-1) ?? detail;
  const held = namespaceHold(reason);
  if (held) return held;
  if (reason.startsWith("attempt protection inventory checkpointed")) return "protection_checkpoint";
  if (reason.startsWith("attempt protection marker budget")) return "protection_marker_limit";
  if (/^attempt protection (snapshot budget|inventory (changed|invalidated))/.test(reason))
    return reason.startsWith("attempt protection snapshot") ? "protection_budget" : "protection_changed";
  if (reason.startsWith("checkout link inventory exceeded")) return "checkout_budget";
  if (reason.startsWith("checkout changed")) return "checkout_changed";
  if (/^(?:attempt mutation fence|attempt permission repair|attempt namespace|namespace).*budget/.test(reason)
    || reason.startsWith("tick deadline leaves no bounded namespace") || reason.startsWith("namespace tick deadline")) {
    if (reason.includes("mutation fence")) return "mutation_fence_budget";
    if (reason.includes("permission repair")) return "permission_budget";
    return "namespace_budget";
  }
  if (reason.startsWith("attempt measurement")) return "allocation_budget";
  if (reason.startsWith("mount boundary")) return "mount_boundary";
  if (reason.startsWith("run budget")) return "tick_budget";
  if (reason.startsWith("tick deadline")) return deadline;
  if (reason.includes("unavailable")) return "proof_unavailable";
  return "proof_changed";
}

/** Retire and replay also report wrapped filesystem errors as diagnostics. */
export const attemptTempPermissionRefused = (detail: string) => /\b(?:EACCES|EPERM)\b/.test(detail);

/** Keep child-command failures useful even when stderr is empty (timeouts,
 * signals and output bounds). Bound each diagnostic before it reaches a log. */
export function attemptTempFailureDetail(error: unknown, depth = 0): string {
  if (depth >= 3) return "cause depth limit";
  if (!error || typeof error !== "object") return String(error).slice(0, 2048);
  const value = error as { name?: string; message?: string; code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown; cause?: unknown };
  // execFile puts the entire command in message. Reserve the beginning of
  // the retained 1 KiB failure for the status and the actual error output.
  return [
    value.code !== undefined ? `code=${String(value.code)}` : "",
    value.signal !== undefined ? `signal=${String(value.signal)}` : "", value.killed ? "killed=true" : "",
    value.stderr !== undefined ? `stderr=${String(value.stderr).trim().slice(0, 512) || "(empty)"}` : "",
    value.cause ? `cause=${attemptTempFailureDetail(value.cause, depth + 1).slice(0, 768)}` : "",
    value.message || value.name || "unknown error"].filter(Boolean).join("; ").slice(0, 2048);
}
