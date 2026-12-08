import type { StructuredHostRetirementReport } from "./structuredHostRetirement";

type SubjectEpisodes = { conversationId: string | null; byClause: Record<string, string> };
type LegacyEpisode = { condition: string; since: string };
export type RetirementAlertEpisodes = Record<string, SubjectEpisodes | LegacyEpisode>;

export function retirementAlertSince(episodes: RetirementAlertEpisodes | undefined, key: string,
  conversationId: string | null, clause: string): string | undefined {
  const subject = episodes?.[key];
  if (!subject) return undefined;
  if ("byClause" in subject) return subject.conversationId === conversationId ? subject.byClause[clause] : undefined;
  return subject.condition === JSON.stringify([conversationId, clause]) ? subject.since : undefined;
}

export function retirementAlertEpisodes(report: StructuredHostRetirementReport,
  previous: RetirementAlertEpisodes | undefined, candidates?: ReadonlySet<string>,
  qualified?: ReadonlyMap<string, string | null>): Record<string, SubjectEpisodes> {
  const episodes: Record<string, SubjectEpisodes> = {};
  for (const [key, stored] of Object.entries(previous ?? {})) {
    if (candidates && !candidates.has(key)) continue;
    if ("byClause" in stored) {
      episodes[key] = { conversationId: stored.conversationId, byClause: { ...stored.byClause } };
    } else {
      // Earlier reports stored one JSON tuple per generation.
      const [conversationId, clause] = JSON.parse(stored.condition);
      episodes[key] = { conversationId, byClause: { [clause]: stored.since } };
    }
  }

  const subject = (key: string, conversationId: string | null) => {
    if (episodes[key]?.conversationId !== conversationId) episodes[key] = { conversationId, byClause: {} };
    return episodes[key]!.byClause;
  };
  for (const [key, conversationId] of qualified ?? []) {
    // A qualified host has passed every work clause. Cleanup can still be owed.
    const clauses = subject(key, conversationId);
    for (const clause of Object.keys(clauses)) if (clause !== "failed") delete clauses[clause];
  }
  for (const row of report.refused) {
    const clauses = subject(row.key, row.conversationId);
    for (const passed of row.passed ?? []) delete clauses[passed];
    if (row.undetermined) clauses[row.clause] ??= report.startedAt;
    else delete clauses[row.clause];
  }
  const failed = new Set(report.failed.map(row => row.key));
  for (const row of [...report.retired, ...(report.gone ?? [])]) if (!failed.has(row.key)) delete episodes[row.key];
  for (const row of report.failed) subject(row.key, row.conversationId).failed ??= report.startedAt;
  for (const [key, entry] of Object.entries(episodes)) if (!Object.keys(entry.byClause).length) delete episodes[key];
  return episodes;
}
