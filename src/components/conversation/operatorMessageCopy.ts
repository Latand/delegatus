import type { Locale } from "@/lib/i18n";
import type { OperatorMessageState } from "@/lib/runtime/operatorMessageState";

const copy = {
  en: {
    accepted: "Accepted", confirmed: "Delivered", lost: "Not delivered", unknown: "Delivery unconfirmed",
    "awaiting-turn": "Waiting for the current turn to finish",
    "claude-echo": "Claude acknowledged this input",
    "claude-result": "Claude listed this input in the result",
    "claude-input": "Claude consumed this input",
    "claude-transcript": "Recorded in the Claude transcript",
    "codex-rollout": "Recorded in the Codex transcript",
    "codex-queue": "Codex recorded this queued input",
    "codex-live": "Codex read this input in the turn you chose",
    rejected: "Rejected before dispatch", "journal-fence": "Stopped before execution", "reservation-fence": "Stopped before dispatch",
  },
  uk: {
    accepted: "Прийнято", confirmed: "Доставлено", lost: "Не доставлено", unknown: "Доставку не підтверджено",
    "awaiting-turn": "Очікує завершення поточного ходу",
    "claude-echo": "Claude підтвердив цей ввід",
    "claude-result": "Claude вказав це повідомлення в результаті",
    "claude-input": "Claude отримав це повідомлення",
    "claude-transcript": "Записано в історії Claude",
    "codex-rollout": "Записано в історії Codex",
    "codex-queue": "Codex отримав це повідомлення з черги",
    "codex-live": "Codex прочитав це повідомлення у вибраному ході",
    rejected: "Відхилено до відправлення", "journal-fence": "Зупинено до виконання", "reservation-fence": "Зупинено до відправлення",
  },
};

export function operatorMessageCopy(locale: Locale, status: OperatorMessageState) {
  const labels = copy[locale];
  const detail = "proof" in status ? labels[status.proof] : status.state === "accepted" && status.wait ? labels[status.wait] : "";
  return { label: labels[status.state], detail };
}
