import { NextRequest } from "next/server";
import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { readRoleMemoryPanel, ROLE_MEMORY_RULE_ID, RolePanelInputError } from "@/lib/memory/rolePanel";
import { deleteRule, projectViewAsync, restoreRule, revertRule, RoleMemoryRefusal } from "@/lib/memory/roleStore";
import { runPrivacyWork } from "@/lib/links/taskPageWorker";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/* Role memory for one project: the role, project and machine rules it reads,
   for the rules window (docs/design/role-memory.md §3.1). POST removes a rule
   from the injected list or puts one back; both stay in its history. Local
   only: nothing here is sent to a linked board. */
const NO_STORE = { headers: { "Cache-Control": "no-store" } };
async function answer(project: string) {
  try { return Response.json(await projectViewAsync(project), NO_STORE); }
  catch { return Response.json({ error: "unavailable" }, { status: 503, ...NO_STORE }); }
}
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const project = params.get("project");
  if (!params.has("panel")) return project && project.length <= 256 ? answer(project) : Response.json({}, { status: 400 });
  const kind = params.get("panel");
  const target = params.get("target") ?? "";
  const cursor = params.get("cursor") ?? "";
  const scoped = kind === "active" || kind === "left";
  const byRule = kind === "versions" || kind === "rule";
  if (!project?.trim() || project.length > 256 || project.includes("\0") || target.length > 512 || target.includes("\0")
    || cursor.length > 2048 || !/^[A-Za-z0-9_-]*$/.test(cursor)
    || !(kind === "overview" || kind === "passes" || scoped || byRule)
    || (scoped || byRule) !== Boolean(target) || (byRule && !ROLE_MEMORY_RULE_ID.test(target)) || (kind === "rule" && cursor)) {
    return Response.json({}, { status: 400, ...NO_STORE });
  }
  try {
    const body = await readRoleMemoryPanel(project, { kind, target, cursor });
    return new Response(body, { headers: { ...NO_STORE.headers, "Content-Type": "application/json" } });
  } catch (error) {
    if (error instanceof RolePanelInputError) return Response.json({}, { status: 400, ...NO_STORE });
    return Response.json({ error: "unavailable" }, { status: 503, ...NO_STORE });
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
    if (body.action === "delete") deleteRule(body.ruleId);
    else if (body.action === "restore") restoreRule(body.ruleId);
    else if (body.action === "revert") revertRule(body.ruleId);
    else {
      const { value: undo } = await runPrivacyWork({ kind: "curation-undo", passId: body.ruleId });
      return Response.json({ ...await projectViewAsync(body.project), undo }, NO_STORE);
    }
    return answer(body.project);
  } catch (error) {
    if (error instanceof RoleMemoryRefusal) return Response.json({ error: error.code }, { status: 409 });
    // The shared helper may have been created by another compiled entry point.
    // These two fixed protocol codes survive its distinct refusal constructor.
    if (error && typeof error === "object" && "code" in error && (error.code === "CURATE_LIVE" || error.code === "CURATE_INVALID")) return Response.json({ error: error.code }, { status: 409 });
    return Response.json({ error: "write_failed" }, { status: 500 });
  }
}
