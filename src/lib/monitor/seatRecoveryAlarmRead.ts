import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import type { AgentRegistry } from "@/lib/agent/registry";
import { translate } from "@/lib/i18n/core";
import { projectTitle } from "@/lib/displayNames";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { seatRecoveryAlarmCardText, type SeatRecoveryAlarmView } from "@/lib/orchestrator/seatRecoveryAlarm";
import { isLegatusProject } from "@/lib/projects/serviceProject";

import type { SeatHostRecoveryAlarm } from "./seatHostRecovery";
import type { SeatTickProjectState } from "./types";

/** One page of open deliveries is the most a keyed read returns; a full page is a lower bound, not a count. */
const OPEN_DELIVERY_PAGE = 256;

type AlarmRegistry = Pick<AgentRegistry, "incomingDeliveryHealth" | "openDeliveries">;

export interface SeatRecoveryAlarmInput {
  project: string;
  state: Pick<SeatTickProjectState, "hostRecoveryAlarm" | "hostRecovery">;
  /** The seat that is designated now; an alarm for another epoch or conversation reads as none. */
  seat: { conversationId?: string | null; seatEpoch: number };
  registry: AlarmRegistry;
  projectName: string;
  now: number;
}

const attempt = <T>(read: () => T): T | null => { try { return read(); } catch { return null; } };

const KIND = { "orphan-retirement": "unfinished-session", "host-claim": "replacement-failed", "unverified-delivery": "unconfirmed-messages" } as const;

/** The alarm's fields that need no registry read. */
function baseView(alarm: SeatHostRecoveryAlarm, project: string, projectName: string): SeatRecoveryAlarmView {
  const loss = alarm.reason !== "unverified-delivery";
  const role = isLegatusProject(project) ? "legatus" : "orchestrator";
  const recovered = !loss && !!alarm.recoveredAt;
  return {
    kind: KIND[alarm.reason], role, projectName: role === "legatus" ? "" : projectName,
    conversationId: alarm.conversationId, seatEpoch: alarm.seatEpoch,
    since: loss ? alarm.lostAt ?? alarm.since : alarm.since,
    lastUnresponsiveAt: recovered ? alarm.lastLostAt ?? alarm.lostAt ?? null : null,
    recovered, unconfirmed: null, waiting: null, nextAttemptAt: null,
  };
}

/**
 * The alarm as the operator reads it: the persisted evidence joined to the
 * counts the delivery registry holds right now. An unreadable count stays
 * unknown instead of turning into zero, and a block whose unconfirmed
 * deliveries have since settled reads as no alarm.
 */
export function seatRecoveryAlarmView(input: SeatRecoveryAlarmInput): SeatRecoveryAlarmView | null {
  const alarm = input.state.hostRecoveryAlarm;
  if (!alarm || !input.seat.conversationId || alarm.conversationId !== input.seat.conversationId || alarm.seatEpoch !== input.seat.seatEpoch) return null;
  const loss = alarm.reason !== "unverified-delivery";
  const conversationId = alarm.conversationId as ViewerConversationId;
  const view = baseView(alarm, input.project, input.projectName);
  if (!loss) {
    const unconfirmed = attempt(() => input.registry.incomingDeliveryHealth(conversationId)?.uncertain ?? 0);
    return unconfirmed === 0 ? null : { ...view, unconfirmed };
  }
  const queued = attempt(() => input.registry.openDeliveries(conversationId, ["held", "assigned"]).length);
  const retry = input.state.hostRecovery;
  const retryAt = alarm.reason === "host-claim" && retry?.conversationId === alarm.conversationId && retry.seatEpoch === alarm.seatEpoch
    && (retry.state === "unrevived" || retry.state === "unstable") && retry.retryAt && Date.parse(retry.retryAt) > input.now ? retry.retryAt : null;
  return { ...view, waiting: queued !== null && queued < OPEN_DELIVERY_PAGE ? queued : null, nextAttemptAt: retryAt };
}

/** The card the project board keeps for a standing alarm, in the operator's language and time zone. */
export function seatRecoveryAlarmBoardText(alarm: SeatHostRecoveryAlarm, project: string, projectName: string, now: number,
  locale: "uk" | "en" = operatorLocale() === "en" ? "en" : "uk"): string {
  return seatRecoveryAlarmCardText(baseView(alarm, project, projectName), (key, params) => translate(locale, key, params), locale, now, operatorTimeZone());
}

/** A project's name as a person reads it: the resolver's answer, else the readable form of its key. */
export function seatAlarmProjectName(project: string, resolved?: () => string | null): string {
  return attempt(() => resolved?.()) ?? projectTitle(project) ?? project;
}
