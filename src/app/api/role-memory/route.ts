import { NextRequest } from "next/server";
import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { curationNextAt } from "@/lib/memory/curation/store";
import { readRoleMemoryPanel, ROLE_MEMORY_RULE_ID, ROLE_PANEL_RULE_IDS, RolePanelInputError } from "@/lib/memory/rolePanel";
import { RULE_SEARCH_CHARS, type RuleListQuery } from "@/lib/memory/rulePanelLists";
import { deleteRule, restoreRule, revertRule, RoleMemoryRefusal } from "@/lib/memory/roleStore";
import { CHANGE_KINDS, type RoleMemoryRule } from "@/lib/memory/roleTypes";
import { runPrivacyWork } from "@/lib/links/taskPageWorker";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/* Role memory for one project: the role, project and machine rules it reads,
   for the rules window (docs/design/role-memory.md §3.1). Every GET is one
   bounded page (role-memory-panel-reads.md), and a search is the one read that
   comes as a POST: its words would stand in a URL, which servers log. Any other
   POST removes a rule from the injected list or puts one back; both stay in
   its history, and the answer names what changed. Local only: nothing here is sent to a linked board. */
const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const changed = ({ id, state, changedAt }: RoleMemoryRule) => Response.json({ rule: { id, state, changedAt } }, NO_STORE);
/* What stopped a read. Errors that carry a code can name a file in their text, so the code speaks for them. */
const failureReason = (error: unknown) => error instanceof Error
  ? "code" in error && typeof error.code === "string" ? error.code : error.message : "unknown";
const PASS_ID = /^curate_[0-9a-f]{24}$/;
/** More than anything this route is sent: the longest is a search with a cursor, a level and its words. */
const BODY_BYTES = 8 * 1024;
/** The body as text, or null once it goes past the limit. What is over it is never held or waited for. */
async function boundedBody(request: NextRequest): Promise<string | null> {
  const reader = request.body?.getReader(), chunks: Uint8Array[] = [];
  if (!reader) return "";
  let bytes = Number(request.headers.get("content-length") ?? 0) > BODY_BYTES ? Infinity : 0;
  while (bytes <= BODY_BYTES) {
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    bytes += value.byteLength; chunks.push(value);
  }
  void reader.cancel().catch(() => {});
  return null;
}
const SEARCH_FIELDS = ["panel", "project", "target", "list", "order", "only", "q", "cursor"];
/* The options of a `rules` read, or null when one is unknown or two do not go together. */
function ruleListQuery(params: URLSearchParams, scope: string): RuleListQuery | null {
  const list = params.get("list") ?? "active", order = params.get("order") ?? (list === "removed" ? "left" : "oldest");
  const only = params.get("only") ?? undefined, search = params.get("q")?.trim() || undefined;
  if (list !== "active" && list !== "removed" || order !== "oldest" && order !== "newest" && !(order === "left" && list === "removed")
    || only !== undefined && !(list === "active" && (only === "new" || only === "reworded" || only === "marked"))
    || search !== undefined && (search.length > RULE_SEARCH_CHARS || search.includes("\0"))) return null;
  return { list, order, ...(only ? { only } : {}), ...(scope ? { scope } : {}), ...(search ? { search } : {}) };
}
/** A URL never carries the words of a search. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  return params.has("q") ? Response.json({}, { status: 400, ...NO_STORE }) : read(params, request.signal);
}
async function read(params: URLSearchParams, signal: AbortSignal) {
  const project = params.get("project");
  const kind = params.get("panel");
  let target = params.get("target") ?? "";
  const cursor = params.get("cursor") ?? "";
  const scoped = kind === "active" || kind === "left";
  const byRule = kind === "versions" || kind === "rule";
  if (!project?.trim() || project.length > 256 || project.includes("\0") || target.length > 512 || target.includes("\0")
    || cursor.length > 2048 || !/^[A-Za-z0-9_-]*$/.test(cursor)
    || !(kind === "overview" || kind === "passes" || kind === "schedule" || kind === "rules" || kind === "changes" || kind === "run" || scoped || byRule)
    || (kind !== "rules" && (scoped || byRule || kind === "run") !== Boolean(target)) || (kind === "run" && !PASS_ID.test(target)) || (kind === "versions" && !ROLE_MEMORY_RULE_ID.test(target))
    || (kind === "rule" && !(target.split(",").length <= ROLE_PANEL_RULE_IDS && target.split(",").every(id => ROLE_MEMORY_RULE_ID.test(id))))
    || ((kind === "rule" || kind === "schedule") && cursor)) {
    return Response.json({}, { status: 400, ...NO_STORE });
  }
  if (kind === "rules") {
    const wanted = ruleListQuery(params, target);
    if (!wanted) return Response.json({}, { status: 400, ...NO_STORE });
    target = JSON.stringify(wanted);
  }
  if (kind === "run") {
    const only = params.get("only");
    if (only !== null && !(CHANGE_KINDS as readonly string[]).includes(only)) return Response.json({}, { status: 400, ...NO_STORE });
    if (only !== null) target += ` ${only}`;
  }
  if (kind === "changes") {
    target = params.get("only") ?? "";
    if (!["", "added", "reworded", "removed"].includes(target)) return Response.json({}, { status: 400, ...NO_STORE });
  }
  try {
    // The next pass depends on the scope histories. Its reader yields between
    // slices and keeps its own memo, so the pages never wait for it.
    if (kind === "schedule") {
      return Response.json({ nextAt: await curationNextAt(project, signal) }, NO_STORE);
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
  const text = await boundedBody(request).catch(() => "");
  if (text === null) return Response.json({}, { status: 400, ...NO_STORE });
  let body: Record<string, unknown> | null = null;
  try { body = JSON.parse(text) as Record<string, unknown> | null; } catch { /* It is refused below, after who may write is known. */ }
  /* A search reads what a GET reads, for the same callers. */
  if (body && typeof body === "object" && "panel" in body) {
    if (body.panel !== "rules" || !Object.entries(body).every(([field, value]) => SEARCH_FIELDS.includes(field) && typeof value === "string")) {
      return Response.json({}, { status: 400, ...NO_STORE });
    }
    return read(new URLSearchParams(body as Record<string, string>), request.signal);
  }
  const authority = requireOperatorAuthority(request);
  if (!authority.ok) return Response.json({ error: authority.error }, { status: authority.status });
  try {
    if (!body) throw new SyntaxError("body");
    if (typeof body.project !== "string" || !body.project.trim() || body.project.length > 256
      || typeof body.ruleId !== "string" || typeof body.action !== "string" || (body.action === "revert-pass" ? !PASS_ID.test(body.ruleId) : !ROLE_MEMORY_RULE_ID.test(body.ruleId)) || !["delete", "restore", "revert", "revert-pass"].includes(body.action)) return Response.json({}, { status: 400 });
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
