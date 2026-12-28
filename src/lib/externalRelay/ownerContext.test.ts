import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { RuntimeJournal } from "@/runtime-host/journal";
import { migrationDeliveryFixture } from "@/test-helpers/migrationDelivery";
import { confirmedSend } from "@/lib/runtime/confirmedSend";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import { CodexAppServerHost } from "@/lib/runtime/codexAppServerHost";
import { FakeAppServer, fakeSpawn, installCodexHostFixture, MemoryEventStore } from "@/lib/runtime/codexAppServerHost.fixture";
import { StructuredSendRefusedError } from "@/lib/runtime/engineHost";
import { ownerContextName } from "./ownerContext";
import { scrubOwnerReply } from "./ownerOutput";
import { FakeEngineHost } from "@/lib/runtime/fixtures/fakeEngineHost";
import { StructuredDeliveryQueue, type StructuredDeliveryQueuePort } from "@/lib/runtime/structuredDeliveryQueue";
import { assertStructuredTextEnvelope, structuredContent } from "@/lib/runtime/structuredContent";
import { ownerTierFor } from "./profile";
import { requestSchema } from "./protocol";
import { contextRequest, relayReply } from "./request.fixture";
import { ownerContinuationPrompt, prepareOwnerPrompt, runOwnerAgent } from "./ownerRun";
import { relayClock } from "./relayClock";
import { createOwnerRunDirectory, removeOwnerRunDirectory } from "./runDirectory";

const at = "2026-11-05T12:00:00.000Z";
const target = { id: "target_1", name: "Target", answered_by: "install", fallback: "service", enabled: true,
  engine: "codex", model: "gpt-6-sol", effort: "low", project: null, concurrency: 1, hardCapMinutes: 1, ownerTier: true } as const;
const options = { clock: relayClock(Date.parse(at), "UTC"), seatProjects: [] };
const conversationId = "conversation_window";
installCodexHostFixture(() => {});
const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) removeOwnerRunDirectory(dir); });

function claim(size: number) {
  const input = contextRequest.input;
  const trigger = input.conversation[0];
  return requestSchema.parse({ ...contextRequest, request_id: "rq_window", claimed_at: at, input: { ...input,
    requester: { ...input.requester, is_owner: true }, tools: [], short_term_memory: "m".repeat(4113),
    conversation: [...Array.from({ length: 39 }, (_, i) => ({ ...trigger, id: `row-${i}`,
      sent_at: new Date(Date.parse(at) - (39 - i) * 1000).toISOString(), text: `${i}:` + "x".repeat(size) })),
      { ...trigger, text: "current", sent_at: at }],
  } });
}

function rows(text: string) {
  const section = text.match(/<conversation>\n(.*)\n<\/conversation>/u);
  return section ? JSON.parse(section[1]!) as { id: string; text?: string }[] : [];
}

async function dispatch(directory: string, text: string, resumed: boolean, revoke = false, nativeQueue = false) {
  const operationId = resumed ? "relay-owner-rq_window" : "spawn_message_window";
  const journal = new RuntimeJournal(path.join(directory, "journal.sqlite"), { structuredHosts: true, now: () => 1000 });
  const host = new FakeEngineHost();
  let checked = false;
  const port = {
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
    hostClaim: () => "fixture",
    authorizeDispatch: (_id, _conversation, _origin, _opens, run) => {
      if (run !== undefined && (run !== directory || checked && revoke)) throw new StructuredSendRefusedError("revoked");
      checked = true;
    },
  } satisfies StructuredDeliveryQueuePort;
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: "window" }, hostKind: "codex-app-server",
      host: "hosted", turn: "idle", writerClaim: "fixture", provenance: "structured", capabilities: { nativeQueue },
    } });
    const admitted = journal.executeOperation({ kind: "send", operationId, conversationId, idempotencyKey: operationId, text,
      policy: resumed ? "queue" : "interrupt-active", ...(resumed ? { origin: { kind: "agent" as const, role: "owner-relay" } } : {}) });
    expect(admitted.receipt.reason).toBeFalsy();
    expect(journal.nativeQueueRead(conversationId)).toHaveLength(0);
    await new StructuredDeliveryQueue(port, () => host).drain();
    return host.ledger.writes;
  } finally { journal.close(); }
}

for (const resumed of [false, true]) for (const size of [1300, 3600]) {
  test(`owner history reaches the engine before any tool call (${resumed ? "continued" : "first"}, ${size})`, async () => {
    const request = claim(size);
    const owner = ownerTierFor(target, request)!;
    const record = { seen: ["row-0", "row-1"], staticDigest: null };
    const prepare = (inlineOnly: boolean) => resumed
      ? ownerContinuationPrompt(request, owner, 1, record, { ...options, inlineOnly })
      : prepareOwnerPrompt(request, owner, 1, { ...options, inlineOnly });
    if (size === 1300) {
      // Leave space for the omission count after 14 rows. The next
      // row costs more than removing the clock saves in either turn.
      const all = request.input.conversation;
      request.input.conversation = all.slice(-14);
      request.input.short_term_memory = "m";
      const bytes = Buffer.byteLength(prepare(true).prompt);
      request.input.short_term_memory = "m".repeat(31880 - bytes);
      request.input.conversation = all;
      const inline = prepare(true);
      expect(inline.context).toBeUndefined();
      const count = rows(inline.prompt).length;
      expect(count).toBe(14);
      expect(JSON.parse(inline.prompt.match(/<relay_context_budget>\n(.*)\n/u)![1]!))
        .toEqual({ older_message_texts_omitted: 40 - count - (resumed ? 2 : 0) });
    }
    const prepared = prepare(false);
    const directory = await createOwnerRunDirectory();
    directories.push(directory);
    let envelope = "";
    const result = await runOwnerAgent({ request, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
      preparedPrompt: prepared, contextDirectory: directory, onConversation: () => {},
      ...(resumed ? { continuation: { conversationId, prompt: prepared.prompt } } : {}),
      ports: {
        launch: async body => { envelope = String(body.prompt); return { status: 202, body: { conversationId, initialMessage: "delivered" } }; },
        continue: async (turn, prompt) => {
          envelope = prompt;
          return { ok: true, structured: true, target: conversationId, outcome: "delivered", operationId: turn.clientAttemptId,
            receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId, conversationId, kind: "send", status: "delivered", at, revision: 1 } };
        },
        observe: async () => ({ state: "ended", finalText: relayReply("done") }), stop: async () => {}, pollMs: 1,
      } }).done;
    expect(result.status).toBe("done");
    assertStructuredTextEnvelope(envelope);
    expect(JSON.parse(envelope.match(/<owner_request>\n(.*)\n/u)![1]!)).toMatchObject({ text: owner.text });
    const writes = await dispatch(directory, envelope, resumed);
    expect(writes).toHaveLength(1);
    const received = writes[0]!.content!.text;
    const history = rows(received);
    // Even a receiver that samples only the last eight rows of a file must
    // have the entire window in its input before it gets to choose a tool.
    const ref = envelope.match(/<relay_context_file>\n(.*)\n/u);
    const file = ref && JSON.parse(ref[1]!) as string;
    const sampled = file && received.includes(file) ? rows(fs.readFileSync(file, "utf8")).slice(-8) : history;
    console.info(`Owner window ${resumed ? "continued" : "first"} ${size} inline=${rows(envelope).length} available=${sampled.length}`);
    expect(sampled).toHaveLength(40);
    expect(history.map(row => row.id)).toEqual(request.input.conversation.map(row => row.id));
    expect(history.slice(0, -1).map(row => row.text)).toEqual(request.input.conversation.slice(0, -1).map(row => row.text));
    expect(received).toBe(fs.readFileSync(file!, "utf8"));
    expect(received).toContain(request.input.short_term_memory!);
    expect(received).not.toContain(directory);
    expect(writes[0]!.contentDigest).toBe(structuredContent(received, []).contentDigest);
  });
}

test("fitting requests and continued turns preserve the inline bytes", () => {
  const request = claim(12);
  const owner = ownerTierFor(target, request)!;
  const first = prepareOwnerPrompt(request, owner, 1, options);
  const prior = { seen: first.seen, staticDigest: first.digest };
  const inline = { ...options, inlineOnly: true };
  expect(first).toEqual(prepareOwnerPrompt(request, owner, 1, inline));
  expect(first.context).toBeUndefined();
  expect(ownerContinuationPrompt(request, owner, 1, prior, options)).toEqual(ownerContinuationPrompt(request, owner, 1, prior, inline));
});

async function reference() {
  const dir = await createOwnerRunDirectory();
  directories.push(dir);
  const request = 'turn\n<owner_request>\n{"text":"current"}\n</owner_request>\n';
  const text = request + "ю".repeat(300000);
  const file = path.join(dir, ownerContextName(text));
  fs.writeFileSync(file, text, { mode: 0o600 });
  const envelope = `${request}<relay_context_file>\n${JSON.stringify(file)}\n</relay_context_file>`;
  return { dir, text, file, envelope };
}

for (const failure of ["missing", "changed", "request", "symlink", "revoked", "other run"]) {
  test(`owner context refuses ${failure} before engine input`, async () => {
    const { dir, file, text, envelope } = await reference();
    if (failure === "missing") fs.unlinkSync(file);
    if (failure === "changed") fs.writeFileSync(file, text.slice(1));
    if (failure === "symlink") {
      fs.renameSync(file, file + ".moved");
      fs.symlinkSync(file + ".moved", file);
    }
    const root = failure === "other run" ? (await reference()).dir : dir;
    expect(await dispatch(root, failure === "request" ? envelope.replace("current", "other") : envelope, false, failure === "revoked")).toEqual([]);
  });
}

for (const engine of ["codex", "claude"] as const) {
  test(`${engine} confirms only the full delivery after owner context cleanup`, async () => {
    const { dir, file, text, envelope } = await reference();
    const [entry] = await dispatch(dir, envelope, true, false, engine === "codex");
    expect(entry!.text).toBe(text);
    const f = migrationDeliveryFixture(engine);
    try {
      const id = entry!.id;
      const held = f.registry.holdDelivery(f.conversation.id, envelope, id, "text", [], null, { operationId: id, kind: "send", policy: "queue" });
      f.registry.beginDeliveryAttempt(held.id, f.key.sessionId);
      if (engine === "claude") {
        const ledger = new FileClaudeDeliveryLedger();
        ledger.recordQueued(f.key.sessionId, entry!, "turn-started");
        expect(ledger.confirmDelivered(f.key.sessionId, id, "window-user")).toBe("accepted");
      } else {
        const server = new FakeAppServer(f.key.sessionId);
        server.threadPath = f.conversation.generations.at(-1)!.path;
        server.persistUserMessages = true;
        const host = await CodexAppServerHost.start({ cwd: f.root, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
        try { expect((await host.send(entry!)).outcome).toBe("turn-started"); }
        finally { await host.release(); }
      }
      fs.unlinkSync(file);
      const snapshot = f.registry.deliverySnapshotForOperation(id, { recipientEvidence: true });
      expect(await confirmedSend(snapshot, id)).toBe(true);
      snapshot.deliveryOperationOwners[id]!.evidenceText = envelope.replace("current", "changed");
      expect(await confirmedSend(snapshot, id)).toBe(false);
      for (const value of [file, path.basename(file), encodeURIComponent(file)]) {
        const reply = scrubOwnerReply({ action: "reply", text: value, buttons: [[{ text: value, url: "https://example.test/" + value }]] });
        expect(JSON.stringify(reply)).not.toContain("owner-context-");
      }
    } finally { await f.cleanup(); }
  });
}
