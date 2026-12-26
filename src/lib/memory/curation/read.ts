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
import { activeRules, canonicalScope, curatorScopeViews, roleMemoryCollection, RoleMemoryRefusal } from "../roleStore";
import { crossProjectRoleScope, holdsPrinciples, MACHINE_SCOPE, scopeBound, scopeRole, scopeProject } from "../roleScopes";
import { isPrinciple, legacyDecisionPairs, scopeChars } from "../roleConsolidate";
import { type RuleView, type ScopeView } from "../roleTypes";
import { leftRuleCounts, otherProjectRoleRules, roleScopeReadMetadata, ruleUsageCounts, scopeMembershipRows } from "../roleViewSource";
import { swarmRulesForRole } from "../swarmPack";
import { roleMemoryEnabled, swarmRulesEnabled } from "../settings";
import { readDecisionEvidence } from "./decisionEvidence";
import { recordDecisionEvidenceRead, type CuratorPass } from "./store";
import { readabilityHint } from "./readability";
import { waitForStateLock } from "@/lib/state/lockWait";

const PAGE_BYTES = 24_000;
const PRINCIPLES_BYTES = 6_000;
/** The principles a rule of this scope may name as its parent, from the wider
    scopes every one of its readers also reads. A page lists its own scope's. */
function parentPrinciples(scope: string, available: number) {
  const role = scopeRole(scope);
  const wider = [...(role ? [crossProjectRoleScope(role)] : []), MACHINE_SCOPE].filter(key => key !== scope);
  let bytes = 0;
  return wider.flatMap(key => activeRules(key).filter(isPrinciple).reverse().map(rule => ({ id: rule.id, scope: key, rule: rule.rule })))
    .filter(row => (bytes += Buffer.byteLength(JSON.stringify(row)) + 1) <= Math.min(available, PRINCIPLES_BYTES));
}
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
  const { entries, usage, order, reviewEnd } = withProjectAliasSnapshot(aliases, () => scopePageEntries(pass, resolvedScope, views, since, departuresSince));
  if (position && position.order !== order) throw staleScope();
  const offset = position?.offset ?? 0;
  const role = scopeRole(resolvedScope);
  const definition = role ? listRoles().find(r => r.id === role) : null;
  const scaffold = definition ? roleScaffoldBody(definition, Object.fromEntries(definition.parameters.map(parameter => [parameter.key, defaultRoleParameterValue(parameter)]))) + roleFenceBlock(definition) : null;
  const meta = { pass: pass.id, scope: resolvedScope, revision, chars: rules.chars, bound: scopeBound(resolvedScope), attempts, scaffold,
    holdsPrinciples: holdsPrinciples(resolvedScope),
    ...(swarmRulesEnabled() ? { swarmReceiving: true, swarm: role ? swarmRulesForRole(role).map(({ id, rule }) => ({ id, rule, readOnly: true })) : [] } : {}) };
  const cursorFor = (offset: number) => Buffer.from(JSON.stringify({ pass: pass.id, scope: resolvedScope, revision, order, offset })).toString("base64url");
  const entryAt = (index: number): Record<string, unknown> => {
    const raw = entries[index]!;
    const hint = readabilityHint(raw.rule);
    return { ...raw, ...(usage[raw.id] ?? { applied: 0, misled: 0 }), ...(hint ? { readabilityHint: hint } : {}) };
  };
  const end = offset < reviewEnd ? reviewEnd : entries.length;
  // Reserve the first rule and the longest possible cursor before adding optional parents.
  const page = offset < end ? [entryAt(offset)] : [];
  const longestCursor = offset + page.length < entries.length ? cursorFor(entries.length) : null;
  let bytes = Buffer.byteLength(JSON.stringify({ ...meta, principles: [], rules: page, reviewComplete: false, cursor: longestCursor }));
  if (bytes > PAGE_BYTES) throw new RoleMemoryRefusal("CURATE_PAGE", "a rule exceeds the read budget; read its versions in the operator window");
  const principles = parentPrinciples(resolvedScope, PAGE_BYTES - bytes);
  bytes += Buffer.byteLength(JSON.stringify(principles)) - 2; // The empty array is already counted.
  while (offset + page.length < end) {
    const entry = entryAt(offset + page.length);
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes + size > PAGE_BYTES) break;
    page.push(entry); bytes += size;
  }
  const next = offset + page.length;
  return { ...meta, principles, rules: page, reviewComplete: next >= reviewEnd, cursor: next < entries.length ? cursorFor(next) : null };
}

function inventory(pass: CuratorPass, scopes: string[], views: ScopeView[]) {
  const byScope = new Map(views.map(view => [view.scope, view]));
  const foreign = scopes.filter(scope => !byScope.has(scope));
  const membership = new Map(scopeMembershipRows(foreign).map(row => [row.scope, row]));
  const leftCounts = leftRuleCounts(foreign.filter(scope => membership.has(scope) || pass.budgetSweepCandidates?.[scope]?.length));
  const collection = roleMemoryCollection();
  const correctionCounts = new Map(views.map(s => [s.scope, s.active.filter(isPendingCorrection).length + s.left.filter(isPendingCorrection).length]));
  const corrections = (key: string) => correctionCounts.get(key) ?? 0;
  const ordered = scopes.slice().sort((a, b) => Number(corrections(b) > 0) - Number(corrections(a) > 0));
  const rows = ordered.map(key => {
    const held = byScope.get(key);
    const row = membership.get(key);
    const active = row?.active.flatMap(id => { const rule = collection?.get(`r:${id}`); return rule?.kind === "rule" ? [rule] : []; }) ?? [];
    const revision = held?.revision ?? row?.revision ?? 0;
    const mark = held?.curationCheckpoint ?? row?.curationCheckpoint;
    const committed = mark?.revision === revision && (mark.pass === pass.id || pass.checkpoint?.[key] === revision);
    return { scope: key, corrections: corrections(key), revision, chars: held?.chars ?? scopeChars(active), bound: scopeBound(key),
      active: held?.active.length ?? active.length, unlayered: (held?.active ?? active).filter(rule => !rule.layer).length, left: held?.left.length ?? leftCounts.get(key) ?? 0,
      ...(committed ? { committed: true } : {}) };
  });
  const last = (key: string) => (byScope.get(key) ?? membership.get(key))?.curationCheckpoint?.at ?? "";
  const reviewScopes = rows.filter(row => !row.committed && (row.active || row.corrections || byScope.get(row.scope)?.left.some(rule => rule.reason === "budget")))
    .sort((a, b) => Number(b.corrections > 0) - Number(a.corrections > 0)
      || Number(b.chars > b.bound) - Number(a.chars > a.bound) || last(a.scope).localeCompare(last(b.scope)))
    .slice(0, 4).map(row => row.scope);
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
  const local = [
    ...rules.active.slice().reverse().map(({ versions, ...rule }) => ({ kind: "active", ...rule, newSincePass: !!rule.awaitingCuration || rule.changedAt > since, versionCount: versions?.length ?? 0, earlierText: versions?.at(-1) })),
    ...[...required, ...optional.slice(start), ...optional.slice(0, start)]
      .map(({ versions, ...rule }) => ({ kind: "left", ...rule, ...(candidates.has(rule.id) ? { sweepCandidate: true } : {}), newSincePass: rule.changedAt > departuresSince, versionCount: versions?.length ?? 0 })),
  ].sort((a, b) => Number(isPendingCorrection(b)) - Number(isPendingCorrection(a)));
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
  const value = { entries, usage, order, reviewEnd };
  // One machine curator reads one scope at a time. Cache derived evidence only
  // while its frozen scope view is live, with a fixed serialized byte bound.
  delete pageOwner.__llvCuratorScopePage;
  if (Buffer.byteLength(JSON.stringify(value)) <= 8 * 1024 * 1024) {
    pageOwner.__llvCuratorScopePage = { ...value, views: new WeakRef(views), scope, pass: new WeakRef(pass), memoryRevision };
  }
  return value;
}
