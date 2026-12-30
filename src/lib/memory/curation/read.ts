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
import { isPrinciple } from "../roleConsolidate";
import { type RuleView, type ScopeView } from "../roleTypes";
import { lessonObservations } from "../lessonObservations";
import { reviewSignals } from "../ruleSignals";
import { ruleWordingHash, recentRuleFeedback, prepareDecisionWordDates, otherProjectRoleRules, roleScopeReadMetadata, ruleUsageCounts } from "../roleViewSource";
import { swarmRulesForRole } from "../swarmPack";
import { roleMemoryEnabled, roleMemoryRollout, roleMemorySelectorEnabled, swarmRulesEnabled } from "../settings";
import { readDecisionEvidence } from "./decisionEvidence";
import { readInventory } from "./inventory";
import type { CurationEvidence } from "./outcome";
import { recordCurationEvidence, recordDecisionEvidenceRead, type CuratorPass } from "./store";
import { redactMonitorText } from "@/lib/monitor/redact";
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
  if (!roleMemorySelectorEnabled()) throw new RoleMemoryRefusal("CURATE_DISABLED", "role memory is switched off");
  if (scope === "imports") {
    const candidates = await withViewerOperation("memory.import.curation", () => readImportBatch(pass));
    await recordRead(pass, held => held, assertCurrent, signal);
    return { pass: pass.id, candidates };
  }
  await prepareDecisionWordDates();
  if (scope === "decisions") return waitForStateLock("memory.curation-decision-page", () => {
    assertCurrent?.();
    const page = decisionPage(pass, cursor);
    recordDecisionEvidenceRead(pass.id, page.decisions.map(item => item.id));
    return page;
  }, { signal });
  let answer: Awaited<ReturnType<typeof readRuleCuration>>;
  try { answer = await withViewerOperation("memory.curation-read", () => readRuleCuration(pass, scope, cursor, now, signal)); }
  catch (error) {
    // A refusal answers the caller; anything else means the rules went unread.
    if (!(error instanceof RoleMemoryRefusal)) noteReadFailure(pass.id, error);
    throw error;
  }
  await recordRead(pass, held => {
    if ("reviewScopes" in answer) {
      if (held.assigned) return held;
      const over = answer.scopes.filter(row => row.chars > row.bound && answer.reviewScopes.includes(row.scope)).map(row => row.scope);
      return { ...held, assigned: answer.reviewScopes, ...(over.length ? { over } : {}) };
    }
    const seen: CurationEvidence = held.rulesRead ? held : { ...held, rulesRead: true };
    return answer.reviewComplete && held.reviewed?.[answer.scope] !== answer.revision
      ? { ...seen, reviewed: { ...held.reviewed, [answer.scope]: answer.revision } } : seen;
  }, assertCurrent, signal);
  return answer;
}
/** The pass's own record that its curator saw the rules. It is written before
 * the answer leaves, so a pass that worked cannot be settled as unread. */
async function recordRead(pass: CuratorPass, add: (held: CurationEvidence) => CurationEvidence, assertCurrent?: () => void, signal?: AbortSignal) {
  await waitForStateLock("memory.curation-read-evidence", () => {
    assertCurrent?.();
    recordCurationEvidence(pass.id, held => {
      const next = add(held.readAt ? held : { ...held, readAt: new Date().toISOString() });
      return next === held ? null : next;
    });
  }, { signal });
}
function noteReadFailure(pass: string, error: unknown) {
  const cause = redactMonitorText(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim().slice(0, 200);
  try { recordCurationEvidence(pass, held => ({ ...held, readFailures: (held.readFailures ?? 0) + 1, readFailure: cause })); }
  catch { /* The caller already has the read's own error. */ }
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
  if (!scope) return readInventory(pass, now, signal);
  const aliases = projectAliasSnapshot();
  const { resolvedScope, project } = withProjectAliasSnapshot(aliases, () => {
    const scopes = [...new Set(pass.scopes.map(canonicalScope))];
    const resolvedScope = canonicalScope(scope);
    if (!scopes.includes(resolvedScope)) throw new RoleMemoryRefusal("CURATE_SCOPE", "scope does not belong to this pass");
    return { resolvedScope, project: canonicalProject(scopeProject(resolvedScope) ?? pass.project) };
  });
  pipelineSelectionSource();
  // Show evidence on the first page of local scopes only. Cross-project
  // curation must never disclose another project's work history.
  const local = !cursor && scopeProject(resolvedScope) === project && project === canonicalProject(pass.project)
    && roleMemoryEnabled() && !roleMemoryRollout().legacySelection;
  const { attempts, observations } = await readHistoryProjection(db => ({
    attempts: historyAttemptCounts(db, project, now),
    observations: local ? lessonObservations(db, project, now) : null,
  }), { collections: ["pipelines", "pipelines_archive"], signal });
  const views = await curatorScopeViews(project, resolvedScope, now, signal);
  signal?.throwIfAborted();
  if (JSON.stringify(projectAliasSnapshot().aliases) !== JSON.stringify(aliases.aliases)) throw new StateSnapshotChangedError();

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
  const candidates = observations?.matches.size ? rules.active.flatMap(rule => {
    const examples = observations.matches.get(rule.id + ":" + ruleWordingHash(rule.rule));
    return examples ? [{ id: rule.id, sources: [...examples.values()] }] : [];
  }).sort((a, b) => b.sources.length - a.sources.length).slice(0, 3) : [];
  const meta = { pass: pass.id, scope: resolvedScope, revision, chars: rules.chars, bound: scopeBound(resolvedScope), attempts, scaffold,
    ...(observations && observations.summary.measuredTasks ? { lessonStats: observations.summary } : {}),
    ...(candidates.length ? { reviewCandidates: candidates } : {}),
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
  views: WeakRef<ScopeView[]>; scope: string; pass: string; memoryRevision: string | undefined;
};
const pageOwner = globalThis as typeof globalThis & { __llvCuratorScopePage?: ScopePageMemo };
function scopePageEntries(pass: CuratorPass, scope: string, views: ScopeView[], since: string, departuresSince: string): ScopePageEntries {
  const memoryRevision = roleMemoryCollection()?.signature();
  const cached = pageOwner.__llvCuratorScopePage;
  if (cached?.views.deref() === views && cached.scope === scope && cached.pass === pass.id && cached.memoryRevision === memoryRevision) return cached;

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
  const review = reviewSignals(rules, recentRuleFeedback(scopeProject(scope) ?? pass.project));
  for (const item of local) {
    const evidence = review.get(item.id);
    if (evidence) Object.assign(item, { learning: evidence });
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
    pageOwner.__llvCuratorScopePage = { ...value, views: new WeakRef(views), scope, pass: pass.id, memoryRevision };
  }
  return value;
}
