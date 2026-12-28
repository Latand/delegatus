import { recordedChatId } from "@/lib/externalRelay/ownerBridgeContext";
import { selectOwnerDestination } from "@/lib/externalRelay/ownerDestination";
import { readRelayStoreAsync } from "@/lib/externalRelay/store";
import { reportPublicationReference, revisionUrl, type ReportSubject } from "@/lib/forge/publicationReference";
import { reportWords, type ReportLocale } from "./reportWords";
import type { ReportSubjectLine } from "./telegramReport";

/** Whether a report chat is the paired owner's own private chat. Every other
 * chat, including one this machine cannot name, may have other readers. */
async function ownerPrivateChat(chat: string): Promise<boolean> {
  const chatId = recordedChatId(chat);
  if (!chatId || !/^[1-9]\d*$/.test(chatId)) return false;
  const selected = selectOwnerDestination((await readRelayStoreAsync()).relays);
  return !selected.reason && selected.chatId === chatId;
}

/** The link line of a report the owner alone can read, else null. A report
 * another person can read keeps its reference on this machine, where a reply
 * to it is resolved (relay-decision-handoff.md). */
export async function ownerPrivateReportSubject(chat: string, report: ReportSubject, locale: ReportLocale | null): Promise<ReportSubjectLine | null> {
  try {
    if (!await ownerPrivateChat(chat)) return null;
    const reference = reportPublicationReference(report);
    const url = reference.pr?.url ?? reference.link;
    if (!url) return null;
    const words = reportWords(locale).subject;
    const revision = revisionUrl(reference);
    return { label: reference.pr ? `PR ${reference.pr.number}` : words.task, url,
      ...(revision ? { revision: { label: words.revision, url: revision } } : {}) };
  } catch {
    // The report itself matters more than its link line.
    console.warn("bridge report reference unavailable");
    return null;
  }
}
