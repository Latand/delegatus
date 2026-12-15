import type { EphemeralAgentRun } from "@/lib/agent/ephemeral";
import { decidePrototype, prototypeDelivery, type PrototypeDelivery } from "@/lib/prototypeReview/decision";
import { deliverPrototypeDecision } from "@/lib/prototypeReview/deliveryWorker";
import { findPrototypeRound, withPrototypeState } from "@/lib/prototypeReview/store";
import { PrototypeError } from "@/lib/prototypeReview/input";
import type { PrototypeRoute } from "@/lib/prototypeReview/telegramAnswer";
import { prototypeWorld, type PrototypeWorld } from "@/lib/prototypeReview/world";

/** An owner control with the runner's normal lease and cancellation lifetime. */
export function runPrototypeAnswer(match: PrototypeRoute, replyTo: string, authorize: () => void,
  ports: { world?: PrototypeWorld; delivery?: PrototypeDelivery; telegramUserId?: string } = {}): EphemeralAgentRun {
  let cancelled = false;
  const guard = () => { if (cancelled) throw new Error("cancelled"); authorize(); };
  const started = Date.now();
  const done = Promise.resolve().then(async () => {
    guard();
    const reply = (text: string) => {
      guard();
      return { status: "done" as const, answer: { action: "reply", text, reply_to: replyTo }, durationMs: Date.now() - started, code: null, signal: null };
    };
    if (match === "unavailable") return reply("Ця форма недоступна. Відкрийте актуальну форму в Delegatus.");
    const { round } = match;
    const title = round.title.replace(/#proto-\S+|\bpr_[a-f0-9]+\b|\b[a-f0-9]{8,}\b/gi, "").trim();
    const form = title ? `форми «${title}»` : "цієї форми";
    const decided = `Рішення для ${form} уже записано.`;
    const expired = `Термін дії ${form} минув. Відкрийте актуальну форму в Delegatus.`;
    let text: string;
    if ("closed" in match) text = match.closed === "decided" ? decided : expired;
    else if (match.error !== undefined) text = `Не записав: ${match.error}. Яку відповідь обираєте для ${form}? Дайте відповідь на повідомлення з формою.`;
    else {
      try {
        if (await withPrototypeState(() => decidePrototype({ kind: "operator-in-process", authorize: guard, telegramUserId: ports.telegramUserId }, round.taskId, match.input, ports.world))) {
          // Authority is checked while saving. The durable operator decision
          // then uses the same background delivery and boot recovery as the web.
          deliverPrototypeDecision(round.taskId, round.id, { world: ports.world ?? prototypeWorld,
            delivery: ports.delivery ?? prototypeDelivery, now: Date.now });
        }
        const decision = findPrototypeRound(round.taskId, round.id)?.decision;
        if (!decision) throw new Error("decision unavailable");
        const choices = decision.chosen.length ? `варіанти ${decision.chosen.join(", ")}` : "";
        const answers = decision.answers?.map((a, i) => `${i + 1}${a.options.map(n => String.fromCharCode(97 + n)).join("")}${a.other ? "+" : ""}`).join(" ");
        const note = decision.comment ? ` Слова збережено дослівно: «${decision.comment.slice(0, 500)}${decision.comment.length > 500 ? "…» (повний текст у Delegatus)" : "»"}.` : "";
        const recorded = decision.recommendedWithReservation ? "рекомендовані з застереженням" : decision.skipped ? "рекомендовані"
          : decision.answers?.some(a => a.other || a.customText) || (!decision.chosen.length && decision.originalReply) ? "власні відповіді" : "";
        text = `✅ Записав рішення «${round.title}»: ${[recorded, choices, answers ? `відповіді ${answers}` : ""].filter(Boolean).join("; ")}.${note} ${decision.delivery.state === "no-orchestrator"
          ? "Оркестратора зараз немає; рішення збережено в Delegatus."
          : decision.delivery.state === "sent" ? "Оркестратор отримав його." : "Рішення збережено в Delegatus; стан доставки оркестратору — у вебрев’ю."}`;
      } catch (error) {
        guard();
        const reason = error instanceof PrototypeError ? error.message : "рішення зараз недоступне";
        text = reason === "prototype round is already decided" ? decided
          : reason === "prototype round is no longer waiting" || reason === "review not found" ? expired
          : `Не записав рішення для ${form}: ${reason}.`;
      }
    }
    return reply(text);
  }).catch(() => ({ status: cancelled ? "cancelled" as const : "failed" as const,
    answer: null, durationMs: Date.now() - started, code: null, signal: null }));
  // Done settles like an agent run even when the lease or authority was revoked.
  return { pid: null, identity: null, done, cancel: () => { cancelled = true; } };
}
