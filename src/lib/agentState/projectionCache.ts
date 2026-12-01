import type { AgentProjection } from "./model";

// Only the serving reconciler writes volatile observation freshness. Persisted
// semantic rows retain their revision and journal identity on a no-op cycle.
const shared = globalThis as typeof globalThis & { __agentStateObservations?: Map<string, AgentProjection>; __agentObservationRegistries?: WeakMap<AgentProjection, string> };
const rows = shared.__agentStateObservations ??= new Map<string, AgentProjection>();
const registries = shared.__agentObservationRegistries ??= new WeakMap<AgentProjection, string>();
export function cacheAgentObservation(row: AgentProjection, registry: string): void {
  registries.set(row, registry);
  rows.delete(row.subject); rows.set(row.subject, row);
  while (rows.size > 4096) rows.delete(rows.keys().next().value!);
}
export function cachedAgentObservation(subject: string, registry?: string): AgentProjection | null {
  const row = rows.get(subject);
  return row && (!registry || registries.get(row) === registry) ? row : null;
}
/** Current-process evidence can be fresher than the durable semantic row.
 * Callers must still bind it to the current subject revision and validate each
 * fact's validity window before using it to authorize an effect. */
export function cachedAgentObservationForRevision(subject: string, revision: string, registry?: string): AgentProjection | null {
  const row = cachedAgentObservation(subject, registry);
  return row?.facts.revision === revision ? row : null;
}
export function clearAgentObservations(): void { rows.clear(); }
