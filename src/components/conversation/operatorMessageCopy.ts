import { translate, type Locale } from "@/lib/i18n/core";
import type { OperatorMessageState } from "@/lib/runtime/operatorMessageState";

const copy = {
  en: {
    redirected: "Passed to the new orchestrator",
    accepted: "Accepted", confirmed: "Delivered", lost: "Not delivered", unknown: "Delivery unconfirmed",
    "recovering-host": "Waiting for the agent to restart",
    "awaiting-turn": "Waiting for the current turn to finish",
    "claude-echo": "Claude acknowledged this input",
    "claude-result": "Claude listed this input in the result",
    "claude-input": "Claude consumed this input",
    "claude-transcript": "Recorded in the Claude transcript",
    "codex-rollout": "Recorded in the Codex transcript",
    "delivery-progress": "Delivery recorded by the runtime",
    "codex-queue": "Codex recorded this queued input",
    rejected: "Rejected before dispatch", "journal-fence": "Stopped before execution", "reservation-fence": "Stopped before dispatch",
  },
  uk: {
    redirected: "Передано новому оркестратору",
    accepted: "Прийнято", confirmed: "Доставлено", lost: "Не доставлено", unknown: "Доставку не підтверджено",
    "recovering-host": "Очікує перезапуску агента",
    "awaiting-turn": "Очікує завершення поточного ходу",
    "claude-echo": "Claude підтвердив цей ввід",
    "claude-result": "Claude вказав це повідомлення в результаті",
    "claude-input": "Claude отримав це повідомлення",
    "claude-transcript": "Записано в історії Claude",
    "codex-rollout": "Записано в історії Codex",
    "delivery-progress": "Доставку підтверджено в журналі",
    "codex-queue": "Codex отримав це повідомлення з черги",
    rejected: "Відхилено до відправлення", "journal-fence": "Зупинено до виконання", "reservation-fence": "Зупинено до відправлення",
  },
};

export function operatorMessageCopy(locale: Locale, status: OperatorMessageState) {
  const labels = copy[locale];
  const wait = status.state === "accepted" ? status.wait : undefined;
  const detail = "proof" in status ? labels[status.proof]
    : wait === "awaiting-orchestrator" ? translate(locale, "delivery.wait.awaiting-orchestrator")
    : wait ? labels[wait] : "";
  return { label: labels[status.state], detail, redirect: status.state === "confirmed" && status.redirected ? labels.redirected : undefined };
}
