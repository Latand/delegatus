/** Namespaces shared by the producer key builders and the seat channel. */
const bridge = "bridge_d_";
export const seatMessageKeys = {
  bridge,
  recordedCheck: "recorded-check:",
  decision: "prototype-decision:", telegram: `${bridge}telegram_`, telegramLegatus: `${bridge}telegram_legatus_`,
  voice: "voice-", spawn: "spawn_notice_",
  tick: "seat-tick:", boardReport: "board_report_", nudge: "seat-autorotate-nudge-", deputy: "deputy_note_", mandate: "orchmandate_",
} as const;

/** The one message a replaced seat still receives: the notice that it was
    replaced. Its id names the epoch that ended, so every delivery fence can
    admit exactly that operation and a repeated attempt is the same send. */
const retirementNotice = "seat_retired_";
export const seatRetirementNoticeId = (revokedSeatEpoch: number) => `${retirementNotice}${revokedSeatEpoch}`;
export const isSeatRetirementNoticeId = (operationId: string | null | undefined) => operationId?.startsWith(retirementNotice) === true;
