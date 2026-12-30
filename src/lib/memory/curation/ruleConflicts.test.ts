import { seatTickSignalVersion } from "@/lib/monitor/seatTick";
import { memoryProblemSignals } from "../roleProblems";
import { chooseSource } from "../fixtures/source";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { ROLLOUT_FILE } from "../rollout";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { retainRules, scopeChars } from "../roleConsolidate";
import { leaveLessonForOperator, leaveLessonForSeat } from "../roleStage";
import { joinMovedScopes, learnedRulesSnapshot, projectScope, roleMemoryCollection, roleScope } from "../roleStore";
import { ROLE_MEMORY_BOUNDS, type RoleMemoryRule } from "../roleTypes";
import { applyCuration, revertCuratorPass, type CurationApply } from "./apply";
import { claimPass, curationCollection, patchPass, readPass } from "./store";

const PROJECT = "conflict-project", OTHER = "other-project", SCOPE = projectScope(PROJECT);
const ROLE_MEMORY_BOUND = ROLE_MEMORY_BOUNDS.project;
const START = Date.parse("2026-10-20T09:00:00.000Z"), DAY = 86_400_000;
const day = (n: number) => new Date(START + n * DAY).toISOString();
/** A call of the pass, minutes after the pass started on day 10. */
const at = (minute: number) => new Date(START + 10 * DAY + minute * 60_000).toISOString();
const why = "An earlier attempt followed the other instruction by mistake.", note = "The two rules were read side by side.";
const ALWAYS = "Send every finished report to the project channel before closing the task.";
const NEVER = "Keep finished reports on the task and send nothing to the project channel.";
let root: string, previous: string | undefined, made = 0;

beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rule-conflicts-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, ROLLOUT_FILE), JSON.stringify({ version: 1, blockTemporary: false, legacySelection: false }));
  made = 0;
  setSystemTime(START + 10 * DAY);
});
afterEach(() => {
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

const rule = (id: string): RoleMemoryRule => {
  const row = roleMemoryCollection()?.get(`r:${id}`);
  if (row?.kind !== "rule") throw Error("missing fixture rule");
  return row;
};
function put(text: string, said: number, extra: Partial<RoleMemoryRule> = {}, scope = SCOPE): string {
  const id = `r_${(++made).toString(16).padStart(16, "0")}`;
  roleMemoryCollection(true)!.boundedPatch(3, tx => {
    const held = tx.get(`s:${scope}`), row = held?.kind === "scope" ? held : { kind: "scope" as const, scope, revision: 0, active: [], history: [] };
    tx.put({ kind: "rule", id, scope, rule: text, why, state: "active", hints: [], source: { project: PROJECT, pipelineId: "source-lane", stageId: "build", attempt: made, roleId: "builder", fixRound: false, conversationId: "source-writer" }, createdAt: day(said), changedAt: day(said), ...extra });
    tx.put({ ...row, revision: row.revision + 1, active: [...row.active, id] });
  });
  return id;
}
const lesson = (text: string, said: number, scope = SCOPE) => put(text, said, {}, scope);
/** A rule the operator settled on a form. */
const decided = (text: string, said: number, scope = SCOPE) => put(text, said, { wordAt: day(said),
  source: { origin: "decision", project: PROJECT, reviewId: `pr_${String(made).padStart(32, "0")}`, author: "typed" } as never }, scope);
/** A rule the operator gave in a message; no form stands behind it. */
const told = (text: string, said: number) => put(text, said, { wordAt: day(said),
  source: { origin: "decision", project: PROJECT, messageRef: `send-${made}`, author: "typed", roleId: null, fixRound: false } });
const block = (now = at(30)) => learnedRulesSnapshot(PROJECT, "builder", Infinity, undefined, false, now).block;
const pass = () => claimPass({ project: PROJECT, repoDir: root, now: START + 10 * DAY })!;
const plan = (edits: Partial<CurationApply>, order: string[], scope = SCOPE): CurationApply => {
  const held = roleMemoryCollection()!.get(`s:${scope}`);
  return { scopes: [{ scope, revision: held?.kind === "scope" ? held.revision : 0, order }], ...edits };
};
const given = (now = at(30)) => learnedRulesSnapshot(PROJECT, "builder", Infinity, undefined, false, now).rules.map(row => row.id).sort();
const refusal = (call: () => unknown) => { try { call(); } catch (error) { return error as Error & { code?: string }; } throw Error("expected a refusal"); };
const report = { statement: "The two rules give opposite instructions about finished reports.", evidence: "Both came from the operator and neither names the other." };

test("a hold rejects new curator exceptions atomically and the pass can keep ordinary rules", () => {
  const standing = lesson(ALWAYS, 0), passing = lesson(NEVER, 1);
  const p = pass(), revision = roleMemoryCollection()!.revision();
  fs.unlinkSync(path.join(process.env.LLV_STATE_DIR!, ROLLOUT_FILE));
  const edit = { temporary: [{ id: passing, until: day(14), covers: [standing], note }] };
  expect(refusal(() => applyCuration(p, plan(edit, [standing, passing]), at(1)))).toMatchObject({ code: "TEMPORARY_RULES_PAUSED" });
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  applyCuration(p, plan({}, [standing, passing]), at(2));
  expect(given()).toEqual([standing, passing].sort());
});

test("a curator merge preserves case and punctuation in an operator instruction", () => {
  const text = "Use the Release branch for every published build.";
  const strict = decided(text, 0), own = lesson("Pick the right branch at publication time.", 2), p = pass();
  const merge = (rule: string) => plan({ merge: [{ into: strict, from: [own], rule, note }] }, [strict]);
  for (const changed of [text.toLowerCase().replace(/^use/, "Use"), text.slice(0, -1)]) {
    expect(unchanged(() => applyCuration(p, merge(changed), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  }
  applyCuration(p, merge(text), at(2));
  expect(rule(strict).rule).toBe(text);
});

test("inside its own scope a merge with the operator's rule keeps the words of their newest rule", () => {
  const older = decided("Send a finished report to the project channel.", 0), newest = decided(ALWAYS, 4), same = lesson("Send finished reports to the channel of the project.", 6);
  const p = pass();
  for (const text of [MERGED, "Send a finished report to the project channel."]) {
    expect(refusal(() => applyCuration(p, plan({ merge: [{ into: older, from: [newest, same], rule: text, note }] }, [older]), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  }
  applyCuration(p, plan({ merge: [{ into: older, from: [newest, same], rule: ALWAYS, note }] }, [older]), at(2));
  expect(given()).toEqual([older]);
  expect(rule(older).rule).toBe(ALWAYS);
});

const MERGED = "Send a finished report to the project channel after a release; keep it on the task after a rehearsal.";
const RELEASE = "Send the finished report to the project channel after a release.", REHEARSAL = "Keep the finished report on the task after a rehearsal.";

const unchanged = (call: () => unknown) => {
  const revision = roleMemoryCollection()!.revision(), rows = roleMemoryCollection()!.snapshot();
  const error = refusal(call);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(roleMemoryCollection()!.snapshot()).toEqual(rows);
  return error;
};

test("a rule from the operator's message is as protected as one from a form", () => {
  const word = told(ALWAYS, 0), own = lesson("Send finished reports to the channel of the project.", 6);
  const p = pass(), revision = roleMemoryCollection()!.revision(), before = rule(word);
  const role = roleScope(PROJECT, "builder"), moved = plan({ move: [{ id: word, to: role, note }] }, [own]);
  moved.scopes.push({ scope: role, revision: 0, order: [word] });
  const edits: CurationApply[] = [
    ...(["stale", "task-specific", "budget"] as const).map(reason => plan({ archive: [{ id: word, reason, note }] }, [own])),
    ...(["duplicate", "contradicted"] as const).map(reason => plan({ archive: [{ id: word, reason, against: own, note }] }, [own])),
    plan({ problem: [{ id: word, note, ...report }] }, [own]),
    plan({ rewrite: [{ id: word, rule: NEVER, note }] }, [word, own]),
    plan({ merge: [{ into: own, from: [word], rule: NEVER, note }] }, [own]),
    moved,
  ];
  for (const edit of edits) expect(refusal(() => applyCuration(p, edit, at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  const seat = { project: PROJECT, conversationId: "fixture-seat" };
  expect(refusal(() => leaveLessonForSeat(seat, { rewrite: { id: word, rule: NEVER, why } }, at(1)))).toMatchObject({ code: "RULE_OPERATOR_DECISION" });
  expect(rule(word)).toEqual(before);
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  // Without a curator the emergency eviction takes the lesson, never the word.
  const spare = lesson("Read the migration notes before changing a table.", 8);
  expect(retainRules([word, own, spare].map(rule), at(2), new Set(), 10).active.map(row => row.id)).toEqual([word, spare]);
});

test.each(["missing", "forms only"])("an operator's message rule merged under an earlier ancestry cache still protects its survivor (%s)", cache => {
  const decisionAncestrySize = cache === "missing" ? undefined : 1;
  const own = lesson(ALWAYS, 6), word = told(ALWAYS, 1), reworded = told(NEVER, 1), other = lesson(NEVER, 5);
  roleMemoryCollection()!.boundedPatch(8, tx => {
    const scope = tx.get(`s:${SCOPE}`);
    if (scope?.kind !== "scope") throw Error("missing scope");
    tx.put({ ...rule(word), state: "merged", reason: "duplicate", mergedInto: own, mergedAt: day(7) });
    // An agent had changed this one's words, so they are no longer the operator's.
    tx.put({ ...rule(reworded), state: "merged", reason: "duplicate", mergedInto: other, mergedAt: day(7), revisedBy: { by: "agent", at: day(3) }, wordingRevision: { by: "agent", at: day(3) } });
    tx.put({ ...rule(own), mergedFrom: [word], decisionAncestrySize });
    tx.put({ ...rule(other), mergedFrom: [reworded], decisionAncestrySize });
    tx.put({ ...scope, active: [own, other] });
  });
  expect(block()).toContain(`- [${own}] ${day(1).slice(0, 10).replaceAll("-", "")}* ${ALWAYS}`);
  expect(block()).toContain(`- [${other}] ${day(5).slice(0, 10).replaceAll("-", "")} ${NEVER}`);
  const p = pass();
  expect(refusal(() => applyCuration(p, plan({ archive: [{ id: own, reason: "stale", note }] }, [other]), at(1)))).toMatchObject({ code: "CURATE_DECISION" });
  applyCuration(p, plan({ archive: [{ id: other, reason: "stale", note }] }, [own]), at(1));
});

test("rules of two projects never merge, and an unconnected pair is left as it is", () => {
  const mine = lesson(RELEASE, 0), theirs = lesson(REHEARSAL, 2, projectScope(OTHER));
  // A machine pass may read both projects; the merge is refused all the same.
  const own = pass();
  curationCollection()!.boundedPatch(1, tx => tx.put({ ...own, scopes: [SCOPE, projectScope(OTHER)] }));
  const p = readPass(own.id)!;
  const both = plan({ merge: [{ into: mine, from: [theirs], rule: MERGED, note }] }, [mine]);
  both.scopes.push({ scope: projectScope(OTHER), revision: 1, order: [] });
  expect(refusal(() => applyCuration(p, both, at(1)))).toMatchObject({ code: "CURATE_PROJECTS" });
  expect(rule(theirs)).toMatchObject({ state: "active", rule: REHEARSAL });
});

test("a move or a split never carries a rule into another project, alone or before a merge", () => {
  const theirs = projectScope(OTHER), role = roleScope(PROJECT, "builder"), foreignRole = roleScope(OTHER, "builder");
  const all = [SCOPE, theirs, role, foreignRole, "machine", "role:*:builder"];
  const mine = lesson(RELEASE, 0), foreign = lesson(REHEARSAL, 2, theirs), narrow = lesson(ALWAYS, 3, role), wide = lesson(NEVER, 3, "machine");
  const own = pass();
  curationCollection()!.boundedPatch(1, tx => tx.put({ ...own, scopes: all }));
  const p = readPass(own.id)!;
  const call = (edits: Partial<CurationApply>, orders: Record<string, string[]> = {}) => ({ ...edits, scopes: all.map(scope => {
    const held = roleMemoryCollection()!.get(`s:${scope}`), row = held?.kind === "scope" ? held : { revision: 0, active: [] as string[] };
    return { scope, revision: row.revision, order: orders[scope] ?? row.active };
  }) }) as CurationApply;
  const parts = (...to: string[]) => to.map((scope, index) => ({ to: scope, rule: index ? REHEARSAL : RELEASE }));
  for (const edits of [
    call({ move: [{ id: foreign, to: SCOPE, note }], merge: [{ into: foreign, from: [mine], rule: MERGED, note }] }, { [theirs]: [], [SCOPE]: [foreign] }),
    call({ move: [{ id: foreign, to: SCOPE, note }], merge: [{ into: mine, from: [foreign], rule: MERGED, note }] }, { [theirs]: [] }),
    call({ move: [{ id: foreign, to: SCOPE, note }] }, { [theirs]: [], [SCOPE]: [mine, foreign] }),
    call({ move: [{ id: narrow, to: foreignRole, note }] }, { [role]: [], [foreignRole]: [narrow] }),
    call({ split: [{ id: mine, note, parts: parts(SCOPE, theirs) }] }, { [theirs]: [foreign, `split:${mine}:1`] }),
    call({ split: [{ id: mine, note, parts: parts(theirs, SCOPE) }] }, { [theirs]: [foreign, mine], [SCOPE]: [`split:${mine}:1`] }),
  ]) expect(unchanged(() => applyCuration(p, edits, at(1)))).toMatchObject({ code: "CURATE_PROJECTS" });

  // Its own project and every level without a project stay open.
  let minute = 1, from = role;
  for (const to of [SCOPE, "role:*:builder", "machine", SCOPE]) {
    const rest = (scope: string) => { const held = roleMemoryCollection()!.get(`s:${scope}`); return held?.kind === "scope" ? held.active.filter(id => id !== narrow) : []; };
    applyCuration(p, call({ move: [{ id: narrow, to, note }] }, { [from]: rest(from), [to]: [...rest(to), narrow] }), at(++minute));
    expect(rule(narrow)).toMatchObject({ scope: to, state: "active", rule: ALWAYS });
    from = to;
  }
  const split = applyCuration(p, call({ split: [{ id: wide, note, parts: parts("machine", theirs) }] }, { [theirs]: [foreign, `split:${wide}:1`] }), at(++minute));
  expect(rule(split.placeholders[`split:${wide}:1`]).scope).toBe(theirs);
});

test("a project-only edit respects a live exception already in machine scope", () => {
  const standing = lesson(ALWAYS, 0), passing = put(NEVER, 4, { expiresAt: day(14), covers: [standing] }, "machine");
  const p = pass();
  curationCollection()!.boundedPatch(1, tx => tx.put({ ...p, scopes: [SCOPE, "machine"] }));
  const current = readPass(p.id)!;
  const move = plan({ move: [{ id: passing, to: SCOPE, note }] }, [standing, passing]);
  move.scopes.push({ scope: "machine", revision: 1, order: [] });
  expect(unchanged(() => applyCuration(current, move, at(1)))).toMatchObject({ code: "TEMPORARY_RULES_PAUSED" });
  const filler = Array.from({ length: 50 }, (_, i) => lesson(("Repeat the check " + i).padEnd(276, "."), 10));
  expect(scopeChars(filler.map(rule))).toBe(ROLE_MEMORY_BOUND - 1);
  expect(given()).not.toContain(standing);
  const edit = plan({ archive: [{ id: standing, reason: "budget", note }] }, filler);
  expect(unchanged(() => applyCuration(current, edit, at(2)))).toMatchObject({ code: "CURATE_TEMPORARY" });
  expect(given(day(14))).toContain(standing);
  expect(given(day(14))).not.toContain(passing);
});

test.each(["covers", "holdsOver"] as const)("joining duplicate rules preserves %s across the alias", field => {
  const old = projectScope(OTHER), held = lesson(ALWAYS, 0, old);
  const common = field === "covers" ? { expiresAt: day(14) } : { operatorWord: { at: day(2) } };
  const current = put(NEVER, 1, common), prior = put(NEVER, 3, { ...common, [field]: [held],
    ...(field === "holdsOver" ? { conflictsWith: [held] } : {}) }, old);
  if (field === "holdsOver") roleMemoryCollection()!.boundedPatch(1, tx =>
    tx.put({ ...rule(held), conflictsWith: [prior], operatorWord: { at: day(1) } }));
  expect(persistProjectAliases([{ source: OTHER, target: PROJECT, displayName: "Same project" }])).toBe(true);
  expect(given()).not.toContain(held);
  joinMovedScopes(at(2));
  expect(given()).toEqual([current]);
  expect(rule(current)[field]).toEqual([held]);
  if (field === "covers") expect(given(day(14))).toEqual([held]);
  else expect(rule(held).conflictsWith).toEqual([current]);
});

test("an alias join keeps two distinct exceptions when merging them would form a cycle", () => {
  const common = { expiresAt: day(14) };
  const first = put(NEVER, 1, common), middle = put(RELEASE, 2, { ...common, covers: [first] });
  const last = put(NEVER, 3, { ...common, covers: [middle] }, projectScope(OTHER));
  expect(persistProjectAliases([{ source: OTHER, target: PROJECT, displayName: "Same project" }])).toBe(true);
  expect(given()).toEqual([last]);
  joinMovedScopes(at(2));
  expect(given()).toEqual([last]);
  expect(rule(first).state).toBe("active");
});

test("a rule leaves as a duplicate only of one that all its readers also read", () => {
  const theirs = projectScope(OTHER), role = roleScope(PROJECT, "builder"), all = [SCOPE, theirs, role, "machine"];
  const mine = lesson(ALWAYS, 0), foreign = lesson("Send each finished report to the project channel.", 2, theirs);
  const copy = lesson("Send finished reports to the channel of this project.", 3, role), wide = lesson("Send a finished report to the channel of its project.", 4, "machine");
  const own = pass();
  curationCollection()!.boundedPatch(1, tx => tx.put({ ...own, scopes: all }));
  const p = readPass(own.id)!;
  const active = () => all.map(scope => { const held = roleMemoryCollection()!.get(`s:${scope}`); return held?.kind === "scope" ? held : { scope, revision: 0, active: [] as string[] }; });
  const call = (id: string, against: string, edits: Partial<CurationApply> = { archive: [{ id, reason: "duplicate", against, note }] }) =>
    ({ ...edits, scopes: active().map(held => ({ scope: held.scope, revision: held.revision, order: held.active.filter(row => row !== id) })) }) as CurationApply;
  const revision = roleMemoryCollection()!.revision(), rows = roleMemoryCollection()!.snapshot();
  // Another project's rule, a narrower one, and the machine's rule for a project's.
  for (const [id, against] of [[foreign, mine], [mine, copy], [wide, mine]] as const) {
    expect(refusal(() => applyCuration(p, call(id, against), at(1)))).toMatchObject({ code: "CURATE_NARROWS" });
  }
  expect(roleMemoryCollection()!.revision()).toBe(revision);
  expect(roleMemoryCollection()!.snapshot()).toEqual(rows);

  applyCuration(p, call(copy, mine), at(2));
  applyCuration(p, call(mine, wide), at(3));
  expect(rule(copy)).toMatchObject({ state: "archived", reason: "duplicate", against: mine });
  expect(given()).toEqual([wide]);
  // A review of an archive may not record what the archive itself could not.
  const spare = lesson(REHEARSAL, 5), odd = lesson(RELEASE, 5);
  roleMemoryCollection()!.boundedPatch(8, tx => {
    for (const [id, fields] of [[spare, { reason: "budget" }], [odd, { reason: "duplicate", against: foreign }]] as const) tx.put({ ...rule(id), state: "archived", ...fields });
    const held = tx.get(`s:${SCOPE}`);
    if (held?.kind === "scope") tx.put({ ...held, active: [] });
  });
  const review = (id: string, against: string) => call("", "", { reviewArchive: [{ id, reason: "duplicate", against, note }] });
  expect(refusal(() => applyCuration(p, review(spare, foreign), at(4)))).toMatchObject({ code: "CURATE_NARROWS" });
  applyCuration(p, review(spare, wide), at(5));
  expect(rule(spare)).toMatchObject({ reason: "duplicate", against: wide });
  // One recorded before this check stays as it was.
  const before = rule(odd);
  applyCuration(p, review(odd, foreign), at(6));
  expect(rule(odd)).toMatchObject({ state: "archived", reason: "duplicate", against: before.against! });
});

const signals = () => memoryProblemSignals(PROJECT, []);

function restoredPair(loose: string, strict: string) {
  roleMemoryCollection()!.boundedPatch(2, tx => {
    tx.put({ ...rule(strict), problem: report, conflictsWith: [loose], holdsOver: [loose], problemEpisode: "existing-episode" });
    tx.put({ ...rule(loose), conflictsWith: [strict] });
  });
}

test("a reported conflict stays pending without automatic delivery or credit during the emergency switch", () => {
  const loose = decided(ALWAYS, 0), strict = decided(NEVER, 1);
  restoredPair(loose, strict);
  const pending = signals(), before = roleMemoryCollection()!.revision();
  expect(pending).toHaveLength(1);
  const shown = pending.map(signal => seatTickSignalVersion(signal, null));
  const previous = process.env.LLV_ROLE_MEMORY;
  try {
    process.env.LLV_ROLE_MEMORY = "off";
    expect(memoryProblemSignals(PROJECT, shown)).toEqual([]);
    expect(roleMemoryCollection()!.revision()).toBe(before);
    expect(signals()).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.LLV_ROLE_MEMORY;
    else process.env.LLV_ROLE_MEMORY = previous;
  }
  expect(signals()).toEqual(pending);
  expect(memoryProblemSignals(PROJECT, shown)).toEqual([]);
  expect(signals()).toEqual([]);
});

test.each(["role first", "project first"])("an incoming cross-level conflict follows the project survivor (%s)", order => {
  const role = roleScope(OTHER, "builder"), old = projectScope(OTHER);
  const kept = lesson(ALWAYS, 0);
  const target = lesson(ALWAYS, 2, old);
  const source = put(NEVER, 3, { conflictsWith: [target], problem: report, problemEpisode: "fixture-event", operatorWord: { at: day(3) } }, role);
  roleMemoryCollection()!.boundedPatch(1, tx => tx.put({ ...rule(target), conflictsWith: [source] }));
  expect(persistProjectAliases([{ source: OTHER, target: PROJECT, displayName: "Project after rename" }])).toBe(true);
  expect(signals()).toHaveLength(1);
  joinMovedScopes(at(1), () => order === "role first" ? [role, old] : [old, role]);
  expect(rule(target).mergedInto).toBe(kept);
  expect(signals()).toHaveLength(1);
  expect(signals()[0].label).toContain(source);
  expect(signals()[0].label).toContain(kept);
  expect(signals()[0].label).not.toContain(target);
  expect(rule(kept).conflictsWith).toEqual([source]);
  expect(rule(source).conflictsWith).toEqual([kept]);
});

test.each([2, 3])("undo cannot revive a hold after its peer was clarified at minute %i", minute => {
  chooseSource("active");
  const loose = decided(ALWAYS, 0), strict = decided(NEVER, 1), p = pass();
  restoredPair(loose, strict);
  applyCuration(p, plan({}, [strict, loose]), at(1));
  patchPass(p.id, { state: "succeeded", endedAt: at(1) });
  const later = claimPass({ project: PROJECT, repoDir: root, now: Date.parse(day(11)) })!;
  const laterAt = (n: number) => new Date(Date.parse(day(11)) + n * 60_000).toISOString();
  applyCuration(later, plan({}, [strict, loose]), laterAt(2));
  patchPass(later.id, { state: "succeeded", endedAt: laterAt(2) });
  leaveLessonForOperator({ project: PROJECT, conversationId: "fixture-operator" }, { rewrite: { id: loose, rule: RELEASE, why } }, laterAt(minute));
  expect(given(day(12))).toEqual([loose, strict].sort());
  const undo = revertCuratorPass(later.id, laterAt(4));
  expect(undo.skipped).toContain(strict);
  expect(given(day(12))).toEqual([loose, strict].sort());
  expect(signals()).toEqual([]);
  expect(rule(strict).holdsOver).toBeUndefined();
  expect(rule(loose).operatorWord?.at).toBe(laterAt(minute));
});


test.each(["source", "peer"])("a retained question blocks a merge from either side (%s)", side => {
  const loose = decided(ALWAYS, 0), strict = decided(NEVER, 1), extra = lesson(RELEASE, 3), p = pass();
  restoredPair(loose, strict);
  const before = signals();
  const id = side === "source" ? strict : loose;
  const rest = side === "source" ? loose : strict;
  const blocked = unchanged(() => applyCuration(p, plan({ merge: [{ into: extra, from: [id], rule: rule(id).rule, note }] }, [rest, extra]), at(2)));
  expect(blocked.code).toMatch(/^(CURATE_CONFLICT|CURATE_TEMPORARY)$/);
  expect(signals()).toEqual(before);
  expect(given()).toEqual([strict, extra].sort());
});
