import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { createHash } from "node:crypto";
import { yieldToRuntime } from "@/lib/cooperative";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { readImportBatch } from "../importCuration";
import { pipelineSelectionSource } from "@/lib/pipelines/store";
import { readHistoryProjection, historyAttemptCounts } from "@/lib/state/historyProjection";
import { listRoles, roleScaffoldBody, roleFenceBlock } from "@/lib/roles/registry";
import { defaultRoleParameterValue } from "@/lib/roles/parameters";
import { canonicalProject, projectAliasSnapshot, withProjectAliasSnapshot } from "@/lib/projects/aliases";
import { canonicalScope, curatorScopeViews, roleMemoryCollection, RoleMemoryRefusal } from "../roleStore";
import { scopeRole, scopeProject } from "../roleScopes";
import { legacyDecisionPairs, scopeChars } from "../roleConsolidate";
import { ROLE_MEMORY_BOUND, type RuleView, type ScopeView } from "../roleTypes";
import { leftRuleCounts, otherProjectRoleRules, roleScopeReadMetadata, ruleUsageCounts, scopeMembershipRows } from "../roleViewSource";
import { swarmRulesForRole } from "../swarmPack";
import { roleMemoryEnabled, swarmRulesEnabled } from "../settings";
import { readDecisionEvidence } from "./decisionEvidence";
import { recordDecisionEvidenceRead, type CuratorPass } from "./store";
import { readabilityHint } from "./readability";
import { checksByScope, checksFor, recordChecksRead } from "./checks";
import { waitForStateLock } from "@/lib/state/lockWait";

const PAGE_BYTES = 24_000;
function isPendingCorrection(rule: RuleView): boolean {
  return rule.operatorCorrection === true && rule.awaitingCuration === true && (rule.state === "active" || rule.reason === "budget");
}

function decisionPage(pass: CuratorPass, cursor?: string) {
  const refs = roleMemoryEnabled() ? pass.decisionEvidence ?? [] : [];
  let offset = 0;
  if (cursor) {
    const match = /^(curate_[a-f0-9]{24}):(\d{1,2})$/.exec(cursor);
    offset = Number(match?.[2]);
    if (match?.[1] !== pass.id || offset >= refs.length) throw new RoleMemoryRefusal("CURATE_PAGE", "decision evidence cursor is stale");
  }
  const decisions: NonNullable<ReturnType<typeof readDecisionEvidence>>[] = [];
  let bytes = 512;
  while (offset < refs.length) {
    const item = readDecisionEvidence(refs[offset]!);
    if (item) {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes + size > PAGE_BYTES && decisions.length) break;
      bytes += size;
      decisions.push(item);
    }
    offset++;
  }
  return { pass: pass.id, decisions, cursor: offset < refs.length ? `${pass.id}:${offset}` : null };
}
/** Local evidence and revision-bound scope cursors. */
export function readCuration(pass: CuratorPass, scope?: undefined, cursor?: string, now?: number): Promise<Extract<Awaited<ReturnType<typeof readRuleCuration>>, { scopes: unknown }>>;
export function readCuration(pass: CuratorPass, scope: "imports", cursor?: string, now?: number): Promise<{ pass: string; candidates: Awaited<ReturnType<typeof readImportBatch>> }>;
export function readCuration(pass: CuratorPass, scope: "decisions", cursor?: string, now?: number): Promise<ReturnType<typeof decisionPage>>;
export function readCuration(pass: CuratorPass, scope?: string, cursor?: string, now?: number, assertCurrent?: () => void, signal?: AbortSignal): ReturnType<typeof readRuleCuration>;
export async function readCuration(pass: CuratorPass, scope?: string, cursor?: string, now = Date.now(), assertCurrent?: () => void, signal?: AbortSignal) {
  if (scope === "imports") return { pass: pass.id, candidates: await withViewerOperation("memory.import.curation", () => readImportBatch(pass)) };
  if (scope === "decisions") return waitForStateLock("memory.curation-decision-page", () => {
    assertCurrent?.();
    const page = decisionPage(pass, cursor);
    recordDecisionEvidenceRead(pass.id, page.decisions.map(item => item.id));
    return page;
  }, { signal });
  return withViewerOperation("memory.curation-read", () => readRuleCuration(pass, scope, cursor, now, signal));
}

async function readRuleCuration(pass: CuratorPass, scope: string | undefined, cursor: string | undefined, now: number, signal?: AbortSignal) {
  for (let retries = 0; ; retries++) {
    try { return await readRuleCurationOnce(pass, scope, cursor, now, signal); }
    catch (error) {
      if (!(error instanceof StateSnapshotChangedError) || retries >= 2) throw error;
      await yieldToRuntime(signal);
    }
  }
}

async function readRuleCurationOnce(pass: CuratorPass, scope: string | undefined, cursor: string | undefined, now: number, signal?: AbortSignal) {
  const aliases = projectAliasSnapshot();
  const { scopes, resolvedScope, project } = withProjectAliasSnapshot(aliases, () => {
    const scopes = [...new Set(pass.scopes.map(canonicalScope))];
    const resolvedScope = scope ? canonicalScope(scope) : null;
    if (resolvedScope && !scopes.includes(resolvedScope)) throw new RoleMemoryRefusal("CURATE_SCOPE", "scope does not belong to this pass");
    return { scopes, resolvedScope, project: canonicalProject(resolvedScope && scopeProject(resolvedScope) || pass.project) };
  });
  if (resolvedScope) pipelineSelectionSource();
  const attempts = resolvedScope ? await readHistoryProjection(db => historyAttemptCounts(db, project, now), { collections: ["pipelines", "pipelines_archive"], signal }) : {};
  const views = await curatorScopeViews(project, resolvedScope, now, signal);
  signal?.throwIfAborted();
  if (JSON.stringify(projectAliasSnapshot().aliases) !== JSON.stringify(aliases.aliases)) throw new StateSnapshotChangedError();
  if (!resolvedScope) return withProjectAliasSnapshot(aliases, () => inventory(pass, scopes, views));

  const held = roleScopeReadMetadata(resolvedScope, pass.id);
  const rules = views[0]!;
  if (held.revision !== rules.revision) throw new StateSnapshotChangedError();
  const revision = held.revision;
  const position = cursor ? readScopeCursor(cursor, pass.id, resolvedScope, revision) : null;
  const since = held.curatedAt ?? "";
  const departuresSince = held.hasPass ? held.departuresSince : since;
  const { entries, usage, order, reviewEnd, checks } = withProjectAliasSnapshot(aliases, () => scopePageEntries(pass, resolvedScope, views, since, departuresSince));
  if (position && position.order !== order) throw staleScope();
  const offset = position?.offset ?? 0;
  const role = scopeRole(resolvedScope);
  const definition = role ? listRoles().find(r => r.id === role) : null;
  const scaffold = definition ? roleScaffoldBody(definition, Object.fromEntries(definition.parameters.map(parameter => [parameter.key, defaultRoleParameterValue(parameter)]))) + roleFenceBlock(definition) : null;
  const meta = { pass: pass.id, scope: resolvedScope, revision, chars: rules.chars, bound: ROLE_MEMORY_BOUND, attempts, scaffold,
    ...(swarmRulesEnabled() ? { swarmReceiving: true, swarm: role ? swarmRulesForRole(role).map(({ id, rule }) => ({ id, rule, readOnly: true })) : [] } : {}) };
  const page: Record<string, unknown>[] = [];
  let bytes = Buffer.byteLength(JSON.stringify(meta)) + 512;
  const end = offset < reviewEnd ? reviewEnd : entries.length;
  while (offset + page.length < end) {
    const raw = entries[offset + page.length]!;
    const hint = readabilityHint(raw.rule);
    const entry = { ...raw, ...(usage[raw.id] ?? { applied: 0, misled: 0 }), ...(hint ? { readabilityHint: hint } : {}) };
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes + size > PAGE_BYTES) {
      if (!page.length) throw new RoleMemoryRefusal("CURATE_PAGE", "a rule exceeds the read budget; read its versions in the operator window");
      break;
    }
    page.push(entry); bytes += size;
  }
  await recordChecksRead(pass.id, page.flatMap(entry => { const mark = checks.get(entry.id as string); return mark ? [[mark.id, mark.seen] as const] : []; }), signal);
  const next = offset + page.length;
  return { ...meta, rules: page, reviewComplete: next >= reviewEnd, cursor: next < entries.length
    ? Buffer.from(JSON.stringify({ pass: pass.id, scope: resolvedScope, revision, order, offset: next })).toString("base64url") : null };
}

type Waiting = { scope: string; correction: boolean; /** Its last review, empty when it had none. */ last: string; markedAt?: string };
/** Four scopes for one pass, from those that wait, given in the order of ordinary work.
 * Marks have the first attention: a mark set since its scope's last review
 * before one a review left open, and among equals the scope longest without a
 * review. Two places go to them at most while other work waits, one of the
 * others to a correction and one to the scope longest without a review, so
 * marks that return every time hold up nobody. */
export function reviewBatch(waiting: readonly Waiting[]): string[] {
  const oldest = [...waiting].sort((a, b) => a.last.localeCompare(b.last)), fresh = (row: Waiting) => row.markedAt! > row.last;
  const marked = oldest.filter(row => row.markedAt), leading = [...marked.filter(fresh), ...marked.filter(row => !fresh(row))];
  if (!marked.length) return waiting.slice(0, 4).map(row => row.scope);
  const batch = new Set(leading.slice(0, 2));
  const add = (from: readonly Waiting[], most = 1) => { for (const row of from) { if (!most || batch.size === 4) return; if (!batch.has(row)) { batch.add(row); most--; } } };
  add(oldest.filter(row => row.correction)); add(oldest); add(leading, 4); add(waiting, 4);
  return [...batch].map(row => row.scope);
}

function inventory(pass: CuratorPass, scopes: string[], views: ScopeView[]) {
  const byScope = new Map(views.map(view => [view.scope, view]));
  const foreign = scopes.filter(scope => !byScope.has(scope));
  const membership = new Map(scopeMembershipRows(foreign).map(row => [row.scope, row]));
  const leftCounts = leftRuleCounts(foreign.filter(scope => membership.has(scope) || pass.budgetSweepCandidates?.[scope]?.length));
  const collection = roleMemoryCollection();
  const correctionCounts = new Map(views.map(s => [s.scope, s.active.filter(isPendingCorrection).length + s.left.filter(isPendingCorrection).length]));
  const corrections = (key: string) => correctionCounts.get(key) ?? 0;
  const checks = checksByScope(pass, scopes), marked = (key: string) => checks.has(key);
  const ordered = scopes.slice().sort((a, b) => Number(marked(b)) - Number(marked(a)) || Number(corrections(b) > 0) - Number(corrections(a) > 0));
  const rows = ordered.map(key => {
    const held = byScope.get(key);
    const row = membership.get(key);
    const active = row?.active.flatMap(id => { const rule = collection?.get(`r:${id}`); return rule?.kind === "rule" ? [rule] : []; }) ?? [];
    const revision = held?.revision ?? row?.revision ?? 0;
    const mark = held?.curationCheckpoint ?? row?.curationCheckpoint;
    // A mark this pass has not read reopens the scope: a report moves no revision.
    const committed = mark?.revision === revision && !checks.get(key)?.unread && (mark.pass === pass.id || pass.checkpoint?.[key] === revision);
    return { scope: key, corrections: corrections(key), revision, chars: held?.chars ?? scopeChars(active), bound: ROLE_MEMORY_BOUND,
      active: held?.active.length ?? active.length, left: held?.left.length ?? leftCounts.get(key) ?? 0,
      ...(marked(key) ? { worthACheck: checks.get(key)!.count } : {}), ...(committed ? { committed: true } : {}) };
  });
  const last = (key: string) => (byScope.get(key) ?? membership.get(key))?.curationCheckpoint?.at ?? "";
  const waiting = rows.filter(row => !row.committed && (row.active || row.corrections || byScope.get(row.scope)?.left.some(rule => rule.reason === "budget")))
    .sort((a, b) => Number(b.corrections > 0) - Number(a.corrections > 0) || Number(b.chars > b.bound) - Number(a.chars > a.bound) || last(a.scope).localeCompare(last(b.scope)));
  const reviewScopes = reviewBatch(waiting.map(({ scope, corrections }) => ({ scope, correction: corrections > 0, last: last(scope), markedAt: checks.get(scope)?.at })));
  return { pass: pass.id, reviewScopes, ...(pass.resumedFrom ? { resumedFrom: pass.resumedFrom } : {}),
    ...(pass.decisionRecoveryCopies?.length ? { decisionRecoveryCopies: pass.decisionRecoveryCopies,
      decisionRecoveryPairs: legacyDecisionPairs.filter(pair => pass.decisionRecoveryCopies!.includes(pair.copy)) } : {}),
    ...(pass.budgetSweepCandidates ? { budgetSweep: Object.entries(pass.budgetSweepCandidates).map(([scope, ids]) => ({ scope, candidates: ids.length })) } : {}),
    ...(roleMemoryEnabled() && pass.decisionEvidence?.length ? { decisions: { scope: "decisions", count: pass.decisionEvidence.length } } : {}),
    ...(pass.importBatch ? { import: { candidates: pass.importBatch.candidates.length, scope: "imports" } } : {}), scopes: rows };
}

const staleScope = () => new RoleMemoryRefusal("CURATE_STALE", "scope or cursor changed; read it again");
function readScopeCursor(cursor: string, pass: string, scope: string, revision: number): { offset: number; order: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (parsed.pass === pass && parsed.scope === scope && parsed.revision === revision
      && Number.isSafeInteger(parsed.offset) && parsed.offset > 0 && typeof parsed.order === "string") {
      return { offset: parsed.offset, order: parsed.order };
    }
  } catch { /* Refuse malformed and obsolete continuations alike. */ }
  throw staleScope();
}

type ScopePageEntries = {
  entries: Array<{ kind: string; id: string; rule: string }>;
  usage: ReturnType<typeof ruleUsageCounts>;
  order: string;
  reviewEnd: number;
  /** The marks on this scope's entries, with what the pass is shown of each. */
  checks: ReturnType<typeof checksFor>;
};
type ScopePageMemo = ScopePageEntries & {
  views: WeakRef<ScopeView[]>; scope: string; pass: WeakRef<CuratorPass>; memoryRevision: string | undefined;
};
const pageOwner = globalThis as typeof globalThis & { __llvCuratorScopePage?: ScopePageMemo };
function scopePageEntries(pass: CuratorPass, scope: string, views: ScopeView[], since: string, departuresSince: string): ScopePageEntries {
  const memoryRevision = roleMemoryCollection()?.signature();
  const cached = pageOwner.__llvCuratorScopePage;
  if (cached?.views.deref() === views && cached.scope === scope && cached.pass.deref() === pass && cached.memoryRevision === memoryRevision) return cached;

  const rules = views[0]!;
  const candidates = new Set(pass.budgetSweepCandidates?.[scope]);
  // Keep the entire revision readable. An ordinary turn only needs the
  // active partition, pending corrections and one rotating archive window.
  const left = rules.left.filter(rule => rule.reason === "budget" || candidates.has(rule.id) || rule.changedAt > departuresSince);
  const required = left.filter(rule => candidates.has(rule.id) || isPendingCorrection(rule));
  const optional = left.filter(rule => !candidates.has(rule.id) && !isPendingCorrection(rule));
  const window = 32;
  const start = ((rules.curationCheckpoint?.archiveRound ?? 0) % Math.max(1, Math.ceil(optional.length / window))) * window;
  const reviewEnd = rules.active.length + required.length + Math.min(window, optional.length - start);
  const checks = checksFor(rules.active.map(rule => rule.id));
  const local = [
    ...rules.active.slice().reverse().map(({ versions, ...rule }) => ({ kind: "active", ...rule, ...(checks.has(rule.id) ? { worthACheck: checks.get(rule.id)!.mark } : {}), newSincePass: !!rule.awaitingCuration || rule.changedAt > since, versionCount: versions?.length ?? 0, earlierText: versions?.filter(version => !version.imported).at(-1) })),
    ...[...required, ...optional.slice(start), ...optional.slice(0, start)]
      .map(({ versions, ...rule }) => ({ kind: "left", ...rule, ...(candidates.has(rule.id) ? { sweepCandidate: true } : {}), newSincePass: rule.changedAt > departuresSince, versionCount: versions?.length ?? 0 })),
  ].sort((a, b) => Number(checks.has(b.id)) - Number(checks.has(a.id)) || Number(isPendingCorrection(b)) - Number(isPendingCorrection(a)));
  for (const entry of local) {
    if (entry.mergedFrom && entry.mergedFrom.length > 16) {
      Object.assign(entry, { mergedFromCount: entry.mergedFrom.length, mergedFrom: entry.mergedFrom.slice(-16) });
    }
  }
  const other = otherProjectRoleRules(scope).map(row => ({ kind: "other-project", id: row.id, scope: canonicalScope(row.scope), rule: row.rule, why: row.why, readOnly: true }));
  const entries = [...local, ...other];
  const usage = ruleUsageCounts(entries.map(entry => entry.id));
  if (roleMemoryCollection()?.signature() !== memoryRevision) throw new StateSnapshotChangedError();
  // The order also includes read-only evidence from other projects. Those
  // writers can move the offset without updating the local scope's revision.
  const order = createHash("sha256").update(JSON.stringify(entries.map(({ id, kind }) => [id, kind]))).digest("base64url");
  const value = { entries, usage, order, reviewEnd, checks };
  // One machine curator reads one scope at a time. Cache derived evidence only
  // while its frozen scope view is live, with a fixed serialized byte bound.
  delete pageOwner.__llvCuratorScopePage;
  if (Buffer.byteLength(JSON.stringify(value)) <= 8 * 1024 * 1024) {
    pageOwner.__llvCuratorScopePage = { ...value, views: new WeakRef(views), scope, pass: new WeakRef(pass), memoryRevision };
  }
  return value;
}
