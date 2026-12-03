import { expect, spyOn, test } from "bun:test";
import { accountManager } from "@/lib/accounts/manager";
import { recordOwnerRelayHandoffOutcome } from "./ownerAuthority";
import { ownerTierFor } from "./profile";
import { requestSchema } from "./protocol";
import { contextRequest, relayReply } from "./request.fixture";
import { ownerAnswer, runOwnerAgent } from "./ownerRun";
import { richRequest } from "./rich.fixture";
import { runClaimedRequest } from "./runner";
import { updateRelayStore, type PairedRelay } from "./store";
import { startTestRelay } from "./testRelay";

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

async function completeGroupHandoff(requestId: string, finalText: string | null) {
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const relay: PairedRelay = {
    id: "relay_group", origin: service.origin, api_base: `${service.origin}/v1`,
    name: "Fixture", description: "", credential: "fixture",
    owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    pairedAt: contextRequest.claimed_at, paused: false,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    targets: [{ id: contextRequest.target_id, name: "Group", answered_by: "install", fallback: "service",
      enabled: true, ownerTier: true, engine: "codex", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 }],
  };
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "codex", accountId: "fixture", kind: "managed", home: process.env.HOME!, transcriptRoot: process.env.HOME!, env: { ...process.env },
  } });
  const conversationId = `conversation_${requestId}`;
  try {
    updateRelayStore(store => ({ ...store, relays: [relay] }));
    await runClaimedRequest(relay, {
      ...contextRequest, request_id: requestId, chat: { key: "fixture-group" },
      answer: { max_chars: 4000, progress: "none" },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } },
    }, undefined, { leaseWorker: false, ownerPorts: {
      launch: async () => ({ status: 202, body: { conversationId } }),
      observe: async () => {
        expect(await recordOwnerRelayHandoffOutcome(conversationId, {
          status: "accepted", project: "fixture-project", code: null,
        })).toBe(true);
        return { state: "ended", finalText };
      },
      stop: async () => { throw new Error("a settled reply needs no cancellation"); },
    } });
    expect(completions).toHaveLength(1);
    return completions[0];
  } finally {
    selection.mockRestore();
    await service.close();
  }
}

test("the group completion after an owner handoff preserves the full multiline reply", async () => {
  const marker = "End of verified handoff reply.";
  const firstLine = "The project seat received the request. ".repeat(9).trimEnd();
  const detail = "The seat has the details.";
  const text = `${firstLine}\n${detail}\n${marker}`;
  expect(text).toHaveLength(407);
  expect(text.indexOf(marker)).toBeGreaterThan(300);
  expect(await completeGroupHandoff("group_handoff_reply", "I will compose the handoff update.\n" + relayReply(text))).toMatchObject({
    outcome: "answered", answer: { action: "reply", text, reply_to: contextRequest.input.respond_to },
  });
});

for (const [kind, finalText] of [["silent", null], ["narration", "I will decide how to report the handoff."]] as const) {
  test(`a group handoff with ${kind} output sends a short acknowledgement`, async () => {
    expect(await completeGroupHandoff(`group_handoff_${kind}`, finalText)).toMatchObject({
      outcome: "answered", answer: { action: "reply", text: "Handed off to the project seat.", reply_to: contextRequest.input.respond_to },
    });
  });
}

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
