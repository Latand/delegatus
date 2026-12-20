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
    rejected: "Rejected before dispatch", "journal-fence": "Stopped before execution", "reservation-fence": "Stopped before dispatch",
    review: "Reviewed messages", count: "Unconfirmed in this list",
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
    rejected: "Відхилено до відправлення", "journal-fence": "Зупинено до виконання", "reservation-fence": "Зупинено до відправлення",
    review: "Перегляд повідомлень", count: "Без підтвердження в списку",
  },
};

export function operatorMessageCopy(locale: Locale, status: OperatorMessageState) {
  const labels = copy[locale];
  const detail = "proof" in status ? labels[status.proof] : status.state === "accepted" && status.wait ? labels[status.wait] : "";
  return { label: labels[status.state], detail };
}

export function reviewCopy(locale: Locale, count: number) {
  return `${copy[locale].review} · ${copy[locale].count} (${count})`;
}
