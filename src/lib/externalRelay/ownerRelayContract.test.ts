import { expect, test } from "bun:test";
import { ownerTierFor } from "./profile";
import { requestSchema } from "./protocol";
import { contextRequest, relayReply } from "./request.fixture";
import { ownerAnswer, runOwnerAgent } from "./ownerRun";
import { richRequest } from "./rich.fixture";

for (const text of ["**Вітаю**", "*Вітаю*", "[Опис](https://example.com/)", "- **Перший**\n- *Другий*", "Звичайна відповідь", "Перший рядок.\r\nДругий рядок.", "x".repeat(4001)])
test(`owner chat replies preserve negotiated Markdown in an explicit reply block (${text.length} chars)`, async () => {
  const request = richRequest();
  const owner = { messageId: request.input.respond_to!, text: "Привіт", requestText: null };
  const result = await runOwnerAgent({ request, owner, accountId: "fixture",
    target: { id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true, engine: "claude", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 },
    hardCapMs: 2000, onConversation: () => {}, ports: {
      launch: async () => ({ status: 202, body: { conversationId: "conversation_chat_reply" } }),
      observe: async () => ({ state: "ended", finalText: "I will draft the reply.\n" + relayReply(text) + "\nDraft complete." }),
      stop: async () => { throw new Error("a settled reply needs no cancellation"); }, pollMs: 1,
    },
  }).done;
  expect(result).toMatchObject({ status: "done", answer: { action: "reply", text, format: "rich_markdown", reply_to: owner.messageId } });
});

test("the default rich reply retains the existing bounded fallback for unsupported content", () => {
  const request = richRequest();
  const owner = { messageId: request.input.respond_to!, text: "Привіт", requestText: null };
  const text = "<b>unsupported</b>" + "x".repeat(4000);
  expect(ownerAnswer(text, request, owner)).toMatchObject({ format: "plain", text: text.slice(0, 3999) + "…" });
});

test("a rich group reply after a project handoff keeps the complete outcome", () => {
  const request = richRequest();
  const owner = { messageId: request.input.respond_to!, text: "Please forward this.", requestText: null };
  const text = "Queued for the project seat.\n\n**Result**\n" + "The record remains available to the group. ".repeat(9).trimEnd();
  const answer = ownerAnswer(text, request, owner, [], true);
  expect(answer).toMatchObject({ action: "reply", format: "rich_markdown", text, reply_to: owner.messageId });
});

const request = requestSchema.parse({ ...contextRequest, answer: { ...contextRequest.answer, max_chars: 4000 },
  input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } },
});
const owner = ownerTierFor({ ownerTier: true }, request)!;

test("ordinary plain owner replies keep multiple lines before a handoff", () => {
  const text = "The first result.\nThe second result.";
  expect(ownerAnswer(text, request, owner)).toMatchObject({ action: "reply", text, reply_to: owner.messageId });
});

test("owner run delivers the refusal outcome and queued board destination to the chat", async () => {
  const reply = "Передачу відхилено. Задача «Виконати зміну» чекає на дошці project-b. Увімкніть перевірки місця оркестратора, щоб він її отримав.";
  const result = await runOwnerAgent({ request, owner, accountId: "fixture",
    target: { id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true, engine: "codex", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 },
    hardCapMs: 2000, onConversation: () => {}, ports: {
      launch: async () => {
        return { status: 202, body: { conversationId: "conversation_fixture" } };
      },
      observe: async () => ({ state: "ended", finalText: relayReply(reply) }),
      stop: async () => { throw new Error("a settled reply needs no cancellation"); }, pollMs: 1,
    },
  }).done;
  expect(result).toMatchObject({ status: "done", answer: { action: "reply", text: reply, reply_to: owner.messageId } });
});

for (const [text, finalText] of [
  ["Proceed with the change", null],
  ["Виконай зміну", "Спочатку перевірю стан запиту."],
  ["Proceed with the change", "<relay_reply>\nAn unfinished reply."],
  ["Proceed with the change", relayReply("First draft.") + "\n" + relayReply("Second draft.")],
  ["Proceed with the change", "Status update.\n[handoff]"],
  ["Proceed with the change", relayReply("[ignore]")],
] as const)
test(`an absent or unusable answer falls back within a small reply budget (${finalText ?? "empty transcript"})`, async () => {
  const boundedRequest = requestSchema.parse({ ...request, answer: { ...request.answer, max_chars: 20 } });
  const result = await runOwnerAgent({ request: boundedRequest, owner: { ...owner, text }, accountId: "fixture",
    target: { id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true, engine: "codex", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 },
    hardCapMs: 2000, onConversation: () => {}, ports: {
      launch: async () => ({ status: 202, body: { conversationId: "conversation_fixture" } }),
      observe: async () => ({ state: "ended", finalText }),
      stop: async () => {},
    },
  }).done;
  expect(result).toMatchObject({ status: "done", answer: { action: "reply", reply_to: owner.messageId } });
  const answer = result.answer as { text: string };
  expect(answer.text).toBe(/[а-яіїєґ]/iu.test(text) ? "Без звіту. Повтори." : "No report. Retry.");
});

test("chat operations can still continue through the service's assistant", async () => {
  const result = await runOwnerAgent({ request, owner, accountId: "fixture",
    target: { id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true, engine: "codex", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 },
    hardCapMs: 2000, onConversation: () => {}, ports: {
      launch: async () => ({ status: 202, body: { conversationId: "conversation_fixture" } }),
      observe: async () => ({ state: "ended", finalText: "[handoff]" }),
      stop: async () => {},
    },
  }).done;
  expect(result).toMatchObject({ status: "done", answer: { action: "handoff", text: "", reply_to: null } });
});
