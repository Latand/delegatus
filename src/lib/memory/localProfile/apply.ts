import { yieldToRuntime } from "@/lib/cooperative";
import { archivedRule, mergedDecisionProvenance } from "../roleConsolidate";
import { scopeRowWithEntry } from "../roleHistoryRows";
import { scopeProject, scopeRole } from "../roleScopes";
import { canonicalScope, roleMemoryCollection, rulePrivacyHints, versionedRule } from "../roleStore";
import type { RoleMemoryRow, RoleMemoryRule, RoleMemoryScopeRow, ScopeHistoryEntry } from "../roleTypes";
import { ProfileError, writeRule } from "./format";
import type { Change } from "./merge";

/** Prepare only affected rows. The caller compares the role collection
 * revision inside the transaction that accepts these rows and the binding. */
export async function profileWrites(changes: readonly Change[], pass: string, at: string) {
  const store = roleMemoryCollection(true)!;
  const records = new Map<string, RoleMemoryRow>();
  const tx = {
    get: (key: string) => records.get(key) ?? store.get(key),
    put: (row: RoleMemoryRule) => { records.set("r:" + row.id, row); },
  };
  const scopes = new Map<string, { row: RoleMemoryScopeRow; active: string[]; entry: ScopeHistoryEntry }>();
  const scope = (key: string) => {
    let held = scopes.get(key);
    if (!held) {
      const old = store.get("s:" + key);
      const row: RoleMemoryScopeRow = old?.kind === "scope" ? old : { kind: "scope", scope: key, active: [], history: [], revision: 0 };
      held = { row, active: [...row.active], entry: { by: "profile", pass, at, revision: row.revision + 1, revisionScope: row.revisionScope ?? key,
        before: row.active, added: [], merged: [], archived: [], prior: [], created: [] } };
      scopes.set(key, held);
    }
    return held;
  };
  // Succession can move the membership list and leave the rule's original
  // scope on its row. Use the scope that currently owns its membership.
  const membership = (row: RoleMemoryRule) => {
    const canonical = canonicalScope(row.scope);
    if (canonical !== row.scope) {
      const held = store.get("s:" + canonical);
      if (held?.kind === "scope" && held.active.includes(row.id)) return canonical;
    }
    return row.scope;
  };
  const prior = (row: RoleMemoryRule, version: string | null) => {
    const entries = scope(membership(row)).entry.prior!;
    if (entries.some(p => p.id === row.id)) return;
    const { rule, why, hints, ...fields } = row;
    void rule; void why; void hints;
    entries.push({ id: row.id, version, fields });
  };
  const unlink = (row: RoleMemoryRule) => {
    const held = scope(membership(row));
    held.active = held.active.filter(id => id !== row.id);
  };
  // Materialize duplicate survivors before linking their losing ids.
  let count = 0;
  for (const change of [...changes.filter(c => c.kind === "put"), ...changes.filter(c => c.kind !== "put")]) {
    if (++count % 32 === 0) await yieldToRuntime();
    const id = change.kind === "put" ? change.row.id : change.id;
    const current = tx.get("r:" + id);
    if (current && (current.kind !== "rule" || current.versionOf)) throw new ProfileError("profile_id_collision", 409);
    if (change.kind !== "put") {
      if (current?.state !== "active") throw new ProfileError("memory_changed", 409);
      prior(current, null);
      unlink(current);
      const { entry } = scope(membership(current));
      if (change.kind === "archive") {
        tx.put(archivedRule(current, at, "profile"));
        entry.archived.push(id);
      } else {
        const target = tx.get("r:" + change.into);
        if (target?.kind !== "rule" || target.state !== "active") throw new ProfileError("memory_changed", 409);
        if (!scope(membership(target)).entry.created!.includes(target.id)) prior(target, null);
        tx.put({ ...target, ...mergedDecisionProvenance(target, [current]), mergedFrom: [...new Set([...(target.mergedFrom ?? []), id])],
          ...(current.operatorCorrection ? { operatorCorrection: true, correctionAt: at } : {}), changedAt: at });
        tx.put({ ...current, state: "merged", reason: "duplicate", mergedInto: target.id, mergedAt: at, changedAt: at });
        entry.merged.push({ from: id, into: target.id });
      }
      continue;
    }
    const input = change.row;
    writeRule(input.scope, input);
    const hints = rulePrivacyHints(input.rule + "\n" + input.why);
    const dest = scope(input.scope);
    if (!current) {
      const copy = change.copyOf ? store.get("r:" + change.copyOf) : null;
      const original = copy?.kind === "rule" ? copy : null;
      tx.put({ ...input, ...(original ? { ...mergedDecisionProvenance(original, [original]), operatorCorrection: original.operatorCorrection,
        correctionAt: original.correctionAt, keptByOperatorAt: original.keptByOperatorAt,
        revisedBy: original.revisedBy, wordingRevision: original.wordingRevision } : {}), kind: "rule", state: "active", createdAt: at, changedAt: at, hints,
        source: original?.source ?? { origin: "profile", project: scopeProject(input.scope) ?? "*", roleId: scopeRole(input.scope), fixRound: false } });
      dest.active.unshift(id);
      dest.entry.created!.push(id);
      dest.entry.added.push(id);
      continue;
    }
    const edited = current.rule !== input.rule || current.why !== input.why;
    const saved = edited ? versionedRule(tx, current, { ...input, hints }, { by: "profile", at }) : null;
    prior(current, saved?.version ?? null);
    const from = scope(membership(current));
    if (saved) (from.entry.rewritten ??= []).push({ id, version: saved.version });
    const moved = from.row.scope !== input.scope;
    if (moved) {
      (from.entry.moved ??= []).push({ id, from: current.scope, to: input.scope });
      unlink(current);
    }
    const restored = current.state !== "active";
    if (restored) (dest.entry.restored ??= []).push(id);
    if (moved || restored) {
      if (current.curatedAt && !restored) dest.active.push(id);
      else dest.active.unshift(id);
    }
    tx.put({ ...(saved?.updated ?? current), scope: input.scope, state: "active", changedAt: at,
      reason: undefined, mergedInto: undefined, mergedAt: undefined,
      ...(moved ? { movedFrom: current.scope } : {}), ...(restored ? { curatedAt: undefined } : {}) });
  }
  for (const [key, { row, active, entry }] of scopes) {
    records.set("s:" + key, scopeRowWithEntry(row, { revision: entry.revision, active }, entry));
  }
  return { records: [...records.values()], scopes: [...scopes.keys()] };
}
