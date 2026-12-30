import { NextRequest } from "next/server";
import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { curationNextAt } from "@/lib/memory/curation/store";
import { readRoleMemoryPanel, ROLE_MEMORY_RULE_ID, ROLE_PANEL_RULE_IDS, RolePanelInputError } from "@/lib/memory/rolePanel";
import { deleteRule, requireMemoryWrites, restoreRule, revertRule, RoleMemoryRefusal } from "@/lib/memory/roleStore";
import type { RoleMemoryRule } from "@/lib/memory/roleTypes";
import { runPrivacyWork } from "@/lib/links/taskPageWorker";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/* Role memory for one project: the role, project and machine rules it reads,
   for the rules window (docs/design/role-memory.md §3.1). Every GET is one
   bounded page (role-memory-panel-reads.md). POST removes a rule from the
   injected list or puts one back; both stay in its history, and the answer
   names what changed. Local only: nothing here is sent to a linked board. */
const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const changed = ({ id, state, changedAt }: RoleMemoryRule) => Response.json({ rule: { id, state, changedAt } }, NO_STORE);
/* What stopped a read. Errors that carry a code can name a file in their text, so the code speaks for them. */
const failureReason = (error: unknown) => error instanceof Error
  ? "code" in error && typeof error.code === "string" ? error.code : error.message : "unknown";
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const project = params.get("project");
  const kind = params.get("panel");
  const target = params.get("target") ?? "";
  const cursor = params.get("cursor") ?? "";
  const scoped = kind === "active" || kind === "left";
  const byRule = kind === "versions" || kind === "rule";
  if (!project?.trim() || project.length > 256 || project.includes("\0") || target.length > 512 || target.includes("\0")
    || cursor.length > 2048 || !/^[A-Za-z0-9_-]*$/.test(cursor)
    || !(kind === "overview" || kind === "passes" || kind === "schedule" || scoped || byRule)
    || (scoped || byRule) !== Boolean(target) || (kind === "versions" && !ROLE_MEMORY_RULE_ID.test(target))
    || (kind === "rule" && !(target.split(",").length <= ROLE_PANEL_RULE_IDS && target.split(",").every(id => ROLE_MEMORY_RULE_ID.test(id))))
    || ((kind === "rule" || kind === "schedule") && cursor)) {
    return Response.json({}, { status: 400, ...NO_STORE });
  }
  try {
    // The next pass depends on the scope histories. Its reader yields between
    // slices and keeps its own memo, so the pages never wait for it.
    if (kind === "schedule") {
      return Response.json({ nextAt: await curationNextAt(project, request.signal) }, NO_STORE);
    }
    const body = await readRoleMemoryPanel(project, { kind, target, cursor });
    return new Response(body, { headers: { ...NO_STORE.headers, "Content-Type": "application/json" } });
  } catch (error) {
    if (error instanceof RolePanelInputError) return Response.json({}, { status: 400, ...NO_STORE });
    return Response.json({ error: "unavailable", reason: failureReason(error) }, { status: 503, ...NO_STORE });
  }
}
export async function POST(request: NextRequest) {
  const rejection = rejectCrossOrigin(request); if (rejection) return rejection;
  const authority = requireOperatorAuthority(request);
  if (!authority.ok) return Response.json({ error: authority.error }, { status: authority.status });
  try {
    const body = await request.json();
    if (typeof body.project !== "string" || !body.project.trim() || body.project.length > 256
      || typeof body.ruleId !== "string" || (body.action === "revert-pass" ? !/^curate_[0-9a-f]{24}$/.test(body.ruleId) : !ROLE_MEMORY_RULE_ID.test(body.ruleId)) || !["delete", "restore", "revert", "revert-pass"].includes(body.action)) return Response.json({}, { status: 400 });
    requireMemoryWrites();
    if (body.action === "delete") return changed(deleteRule(body.ruleId));
    if (body.action === "restore") return changed(restoreRule(body.ruleId));
    if (body.action === "revert") return changed(revertRule(body.ruleId));
    const { value: undo } = await runPrivacyWork({ kind: "curation-undo", passId: body.ruleId });
    return Response.json({ undo }, NO_STORE);
  } catch (error) {
    if (error instanceof RoleMemoryRefusal) return Response.json({ error: error.code }, { status: 409 });
    // The shared helper may have been created by another compiled entry point.
    // These two fixed protocol codes survive its distinct refusal constructor.
    if (error && typeof error === "object" && "code" in error && (error.code === "CURATE_LIVE" || error.code === "CURATE_INVALID")) return Response.json({ error: error.code }, { status: 409 });
    return Response.json({ error: "write_failed" }, { status: 500 });
  }
}
