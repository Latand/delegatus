import { hardenedRedact } from "@/lib/view/compactText";
import { canonicalProject } from "@/lib/projects/aliases";
import { needsYouEntries, type NeedsYouBody } from "@/lib/attention/needsYouProjection";
import { needsYouHolds } from "@/components/attention/attentionQueue";
import type { DoneItemV1 } from "@/lib/done/types";
import { withoutCredentials, withoutLocalPaths } from "../redaction";
import type { Locale } from "../contract";

export interface BriefFacts {
  titles: (string | null)[];
  landed: number;
  failed: number;
  shipped: number;
  lanes: number;
  agents?: { running: number; stalled: number; limitWait: number; partial: boolean };
}

/** Use the panel's order and its open-form predicate. Secret targets, form
 * bodies, links and accounts never enter the speech projection. */
export function briefFacts(project: string, since: number, now: number, board: NeedsYouBody,
  done: readonly DoneItemV1[], agents?: BriefFacts["agents"]): BriefFacts {
  const titles = needsYouEntries(board, null, now / 1000, project).filter(needsYouHolds)
    .map(entry => entry.kind === "prototype" ? entry.notice.title : null);
  const recent = done.filter(row => (row.project === null ? row.kind === "deploy" : canonicalProject(row.project) === project)
    && Date.parse(row.at) > since && Date.parse(row.at) <= now);
  return { titles, agents,
    lanes: board.pipelines.filter(row => canonicalProject(row.project) === project && row.state === "running").length,
    landed: recent.filter(row => row.kind === "pr").length,
    failed: recent.filter(row => row.look === "incident").length,
    shipped: recent.filter(row => row.kind === "deploy" && row.refs.phase === "succeeded").length };
}

/** Keep only ordinary title words. Drop whole tokens before shortening,
 * including PR numbers, paths, handles and abbreviated revisions. */
function titleWords(title: string, secrets: readonly string[], budget: number): string {
  const clean = withoutLocalPaths(withoutCredentials(hardenedRedact(title), secrets));
  const kept: string[] = [];
  for (const token of clean.split(/\s+/u)) {
    const word = token.replace(/^[«“("'‘]+|[»”)"'’,.!?:]+$/gu, "");
    if (!/^\p{L}+(?:[-‑’'ʼ]\p{L}+)*$/u.test(word) || /(?:^|[-‑])(?:pr|id|sha|[a-f]{7,})(?:[-‑]|$)/iu.test(word)) continue;
    if (Buffer.byteLength([...kept, word].join(" ")) > budget) break;
    kept.push(word);
    if (kept.length === 6) break;
  }
  return kept.join(" ");
}

export function speakBrief(facts: BriefFacts, waits: number[], locale: Locale, secrets: readonly string[] = [], cursor = 0) {
  const uk = locale === "uk";
  const { titles, landed, failed, shipped, lanes, agents } = facts;
  const title = titles[cursor];
  const nextCursor = cursor + 1 < titles.length ? cursor + 1 : undefined;
  const subject = title === null ? (uk ? "Запит секрету" : "Secret request") : title ?? "";
  if (cursor) return { speech: titleWords(subject, secrets, 300) || (uk ? "Більше назв немає." : "No more titles."), nextCursor };
  const oldest = waits.reduce((max, age) => Math.max(max, age), 0);
  const first = uk ? `Чекають на вас: ${titles.length}` : `Needs you: ${titles.length}`;
  const requests = uk ? `запитів без відповіді: ${waits.length}${waits.length ? `, найдавнішому ${oldest} хв` : ""}`
    : `requests waiting: ${waits.length}${waits.length ? `, oldest ${oldest} min` : ""}`;
  const changes = uk ? `Злито: ${landed}, збоїв: ${failed}, розгорнуто: ${shipped}`
    : `Merged: ${landed}, failures: ${failed}, deployed: ${shipped}`;
  const live = [uk ? `активних ліній: ${lanes}` : `running lanes: ${lanes}`,
    agents ? (uk ? `агентів: ${agents.running}` : `agents: ${agents.running}`) : (uk ? "дані агентів недоступні" : "agents unavailable"),
    agents?.limitWait && (uk ? `чекають ліміту: ${agents.limitWait}` : `limit waits: ${agents.limitWait}`),
    agents?.stalled && (uk ? `зупинились: ${agents.stalled}` : `stalled: ${agents.stalled}`),
    agents?.partial && (uk ? "дані неповні" : "partial counts")].filter(Boolean).join(", ");
  const tail = `, ${requests}. ${changes}, ${live}. ${uk ? "Розповісти докладніше?" : "Want details?"}`;
  const words = titleWords(subject, secrets, 450 - Buffer.byteLength(first + tail));
  return { speech: first + (words ? ` — ${words}` : "") + tail, nextCursor };
}
