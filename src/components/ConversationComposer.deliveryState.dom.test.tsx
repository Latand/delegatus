/**
 * Issue #264 — delivery state without badge clutter.
 *
 * Successful deliveries render NO persistent chrome (the feed bubble is the
 * receipt even while the transcript lags), failures render once inline with Retry/Edit/Dismiss, and a dismissal
 * persists per conversation across a composer remount.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useSyncExternalStore } from "react";
import { installActEnv } from "@/test-helpers/actEnv";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { runtimePresentationReceipt, terminalRetryOperationId } from "@/lib/runtime/contracts";
import type { RuntimeReceipt } from "@/components/runtime/runtimeModel";
import type { RuntimeSessionView } from "@/hooks/useRuntime";
import type { FileEntry } from "@/lib/types";
import { setLocale, translate } from "@/lib/i18n";
import { installConversationComposerRuntimeForTests, resetConversationComposerRuntimeForTests } from "@/test-helpers/conversationComposerRuntime";

const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  File: dom.File,
  FileReader: dom.FileReader,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
});
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
  matches: false,
  media: query,
  addEventListener() {},
  removeEventListener() {},
});

/* The durable receipt stream stands in for the runtime bus, exactly like the
   pendingImages harness: receipts arrive the way production delivers them. */
const receiptListeners = new Set<() => void>();
let busReceipts: RuntimeReceipt[] = [];
let runtimeView: RuntimeSessionView | null = null;
function publishReceipts(next: RuntimeReceipt[]): void {
  busReceipts = next;
  for (const listener of receiptListeners) listener();
}
function publishRuntimeView(next: RuntimeSessionView | null): void {
  runtimeView = next;
  for (const listener of receiptListeners) listener();
}
import {
  enqueueOutbox,
  nextDispatch,
  publishTranscriptEchoes,
  transcriptEchoBindings,
  visibleOutbox,
  readOutbox,
  resetOutboxForTests,
  updateOutbox,
} from "./conversation/outbox";
import { RuntimeComposerReceipts, ConversationComposer } from "./ConversationComposer";

const realFetch = globalThis.fetch;

beforeEach(() => {
  installConversationComposerRuntimeForTests({
    useRuntimeView: () => useSyncExternalStore(
      (listener) => {
        receiptListeners.add(listener);
        return () => receiptListeners.delete(listener);
      },
      () => runtimeView,
      () => runtimeView,
    ),
    useRuntimeReceipts: () => useSyncExternalStore(
      (listener) => {
        receiptListeners.add(listener);
        return () => receiptListeners.delete(listener);
      },
      () => busReceipts,
      () => busReceipts,
    ),
  });
});

afterEach(() => {
  resetConversationComposerRuntimeForTests();
  setLocale("en");
  globalThis.fetch = realFetch;
  publishReceipts([]);
  publishRuntimeView(null);
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  resetOutboxForTests();
});

const receipt = (overrides: Partial<RuntimeReceipt> & { operationId: string }): RuntimeReceipt => ({
  idempotencyKey: `key-${overrides.operationId}`,
  conversationId: "conv-quiet",
  kind: "send",
  status: "delivered",
  text: "message",
  at: new Date().toISOString(),
  revision: 1,
  ...overrides,
});

test.each(["en", "uk"] as const)("automatic retirement receipts stay out of the composer history in %s", async (locale) => {
  setLocale(locale);
  mockTargets();
  const retirements = Array.from({ length: 8 }, (_, index) => receipt({
    operationId: `retire-${index}`, kind: "kill", origin: "system",
    status: index % 2 ? "failed" : "rejected", reason: "idle-retirement-deferred", text: null,
  }));
  publishReceipts(retirements);
  const { host, root } = await renderInto(<ConversationComposer file={file(1)} />);
  try {
    expect(host.querySelectorAll("[data-receipt-status]")).toHaveLength(0);
    await settle(() => publishReceipts([
      ...retirements,
      receipt({ operationId: "operator-message", status: "failed", reason: "dead-host" }),
      receipt({ operationId: "legacy-kill", kind: "kill", status: "failed", reason: "dead-host", text: null }),
      // The same reason on an explicit kill still belongs to the operator.
      receipt({ operationId: "operator-kill", kind: "kill", origin: "operator", status: "failed",
        reason: "idle-retirement-deferred", text: null }),
      receipt({ operationId: "future-retirement", kind: "kill", origin: "system", status: "failed",
        reason: "another-internal-cause", text: null }),
    ]));
    expect(host.querySelectorAll("[data-receipt-status]")).toHaveLength(3);
    expect(host.querySelector('[data-operation="operator-message"]')).not.toBeNull();
    expect(host.querySelector('[data-operation="operator-kill"]')).not.toBeNull();
    expect(host.querySelector('[data-operation="legacy-kill"]')).not.toBeNull();
    expect(host.querySelector('[data-operation="future-retirement"]')).toBeNull();
    await settle(() => root.render(<ConversationComposer file={file(2)} />));
    expect(host.querySelectorAll("[data-receipt-status]")).toHaveLength(3);
  } finally {
    flushSync(() => root.unmount());
  }
});

test("the standalone receipt stack excludes automatic lifecycle operations in every state", async () => {
  const { host, root } = await renderInto(<RuntimeComposerReceipts
    receipts={(["queued", "delivering", "failed", "rejected", "delivered"] as const).map((status) => receipt({
      operationId: `automatic-${status}`, kind: "kill", origin: "system", status, text: null,
    }))}
    onRetry={() => {}}
    onEdit={() => {}}
  />);
  try {
    expect(host.textContent).toBe("");
    expect(host.querySelectorAll("[data-receipt-status]")).toHaveLength(0);
  } finally {
    await settle(() => root.unmount());
  }
});

const structuredRuntimeView = (
  liveTurn: { turnId: string; text: string } | null,
  engine: "codex" | "claude" = "codex",
): RuntimeSessionView => ({
  session: {
    conversationId: "conv-quiet",
    sessionKey: { engine, sessionId: "conv-quiet" },
    hostKind: engine === "codex" ? "codex-app-server" : "claude-broker",
    host: "hosted",
    turn: liveTurn ? "running" : "idle",
    provenance: "structured",
    revision: 1,
    attentionIds: [],
    recentReceipts: busReceipts,
    accountId: null,
    parentConversationId: null,
    flowId: null,
    workflowId: null,
    cwd: "/repo",
    artifactPath: "/codex-quiet.jsonl",
    capabilities: { steer: true, structuredAttention: true },
    activeTurnId: liveTurn?.turnId ?? null,
    liveTurn,
  },
  uiState: liveTurn ? "working" : "idle",
  attentions: [],
  receipts: busReceipts,
  structuredControlsEnabled: true,
});

const file = (mtimeSeconds: number): FileEntry => ({
  path: "/codex-quiet.jsonl", root: "codex-sessions", name: "codex-quiet.jsonl", project: "viewer",
  title: "Codex", engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: mtimeSeconds,
  size: 1, activity: "idle", proc: "running", pid: null, conversationId: "conv-quiet",
  pendingQuestion: null, waitingInput: null,
} as FileEntry);

async function renderInto(node: React.ReactElement): Promise<{ host: HTMLElement; root: Root }> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
    await new Promise((r) => setTimeout(r, 0));
  });
  return { host, root };
}

const settle = async (fn: () => void) => {
  await act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 0));
  });
};

function mockTargets(): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    return { ok: true, json: async () => ({ ok: true }) } as Response;
  }) as typeof fetch;
}

test("every successful delivery state renders zero persistent chrome in both locales", () => {
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() => root.render(
      <RuntimeComposerReceipts
        receipts={[
          receipt({ operationId: "op-delivered", status: "delivered", text: "one" }),
          receipt({ operationId: "op-answered", status: "answered", text: "two" }),
          receipt({ operationId: "op-steered", kind: "steer", status: "steered", text: "three" }),
          receipt({ operationId: "op-started", status: "turn-started", text: "four" }),
          // the interrupt succeeded — no green «доставлено» pill may pile up
          receipt({ operationId: "op-interrupt", kind: "interrupt", status: "delivered", text: null }),
          receipt({ operationId: "op-interrupted", kind: "interrupt", status: "interrupted", text: null }),
        ]}
        onRetry={() => {}}
        onEdit={() => {}}
        onDismiss={() => {}}
      />,
    ));
    expect(host.querySelector("details")).toBeNull();
    expect(host.querySelector("[data-receipt-status]")).toBeNull();
    expect(host.textContent).toBe("");
    flushSync(() => root.unmount());
  }
});

test("a failure renders once with retry, edit, and dismiss, and dismissal reports every settled attempt", () => {
  setLocale("uk");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const dismissedBatches: string[][] = [];
  const text = "не доставлене повідомлення";
  flushSync(() => root.render(
    <RuntimeComposerReceipts
      receipts={[
        receipt({ operationId: "op-fail-now", status: "failed", reason: "dead-host", text, at: "2026-07-18T10:00:01.000Z" }),
        receipt({ operationId: "op-fail-then", status: "rejected", reason: "dead-host", text, at: "2026-07-18T10:00:00.000Z" }),
      ]}
      onRetry={() => {}}
      onEdit={() => {}}
      onDismiss={(ids) => dismissedBatches.push(ids)}
    />,
  ));

  // One row for the grouped attempts, with the full action set.
  expect(host.querySelectorAll("[data-receipt-message]")).toHaveLength(1);
  const labels = [...host.querySelectorAll("button")].map((b) => b.textContent || b.getAttribute("aria-label"));
  expect(labels).toContain(translate("uk", "runtime.receipt.retry"));
  expect(labels).toContain(translate("uk", "runtime.receipt.edit"));
  const dismiss = host.querySelector("[data-receipt-dismiss]") as HTMLButtonElement;
  expect(dismiss.getAttribute("aria-label")).toBe(translate("uk", "runtime.receipt.dismiss"));
  flushSync(() => dismiss.click());
  expect(dismissedBatches).toEqual([["op-fail-now", "op-fail-then"]]);

  // With the dismissal recorded the row is gone for good.
  flushSync(() => root.render(
    <RuntimeComposerReceipts
      receipts={[
        receipt({ operationId: "op-fail-now", status: "failed", reason: "dead-host", text, at: "2026-07-18T10:00:01.000Z" }),
        receipt({ operationId: "op-fail-then", status: "rejected", reason: "dead-host", text, at: "2026-07-18T10:00:00.000Z" }),
      ]}
      dismissed={new Set(dismissedBatches.flat())}
      onRetry={() => {}}
      onEdit={() => {}}
      onDismiss={() => {}}
    />,
  ));
  expect(host.textContent).toBe("");
  flushSync(() => root.unmount());
});

test("uncertainty uses original-operation recovery and terminal failure uses ordinary retry", async () => {
  setLocale("en");
  const retryLabel = translate("en", "runtime.receipt.retry");
  const view = (status: RuntimeReceipt["status"]) => (
    <RuntimeComposerReceipts
      receipts={[receipt({ operationId: `op-${status}`, status, text: "preserved generation" })]}
      onRetry={() => {}}
      onEdit={() => {}}
      onDismiss={() => {}}
    />
  );
  const { host, root } = await renderInto(view("uncertain"));
  const retries = () => [...host.querySelectorAll("button")]
    .filter((button) => button.textContent === retryLabel);

  expect(host.querySelectorAll("[data-receipt-uncertain-retry]")).toHaveLength(1);
  expect(retries().filter(button => !button.hasAttribute("data-receipt-uncertain-retry"))).toHaveLength(0);
  await settle(() => root.render(view("rejected")));
  expect(retries()).toHaveLength(0);
  await settle(() => root.render(view("failed")));
  expect(retries()).toHaveLength(1);

  await act(async () => root.unmount());
});

test("a dismissed failure stays dismissed across a composer remount", async () => {
  mockTargets();
  publishReceipts([receipt({ operationId: "op-persist", status: "failed", reason: "dead-host", text: "retry або ні" })]);

  const first = await renderInto(<ConversationComposer file={file(1)} />);
  expect(first.host.querySelector("[data-runtime-receipt-stack]")).toBeTruthy();
  const dismiss = first.host.querySelector("[data-receipt-dismiss]") as HTMLButtonElement;
  await settle(() => dismiss.click());
  expect(first.host.querySelector("[data-runtime-receipt-stack]")).toBeNull();
  await act(async () => first.root.unmount());

  // The same receipt is still on the bus after the remount — the persisted
  // dismissal (sessionStorage, conversation identity) keeps it quiet.
  const second = await renderInto(<ConversationComposer file={file(1)} />);
  expect(second.host.querySelector("[data-runtime-receipt-stack]")).toBeNull();
  expect(second.host.querySelector("[data-receipt-dismiss]")).toBeNull();
  await act(async () => second.root.unmount());
});

for (const engine of ["codex", "claude"] as const) {
  test.each(["live turn", "cold tab"])("%s before the delayed " + engine + " record keeps one row", async source => {
    mockTargets();
    const card = "conv-quiet";
    const text = "the assistant is answering this ".repeat(12);
    const responding = receipt({
      operationId: "operation-replied", idempotencyKey: "key-replied",
      at: "2026-07-18T10:00:00.000Z", status: source === "cold tab" ? "delivered" : "delivering",
      turnId: engine === "codex" ? "native-turn" : null, text,
    });
    const id = responding.idempotencyKey;
    const at = Date.parse(responding.at);
    if (source === "live turn") {
      enqueueOutbox(card, { id, text, images: 0, at });
      updateOutbox(card, id, { state: "delivering" });
    }
    publishReceipts([responding, receipt({ operationId: "foreign", conversationId: "other" })]);
    publishRuntimeView(structuredRuntimeView(null, engine));
    const { host, root } = await renderInto(<ConversationComposer file={{ ...file(1), engine }} />);
    try {
      const row = { id: "native-record", text, submissionId: id };
      const visible = (records: typeof row[] = []) => {
        const bound = transcriptEchoBindings(card, records);
        return visibleOutbox(readOutbox(card), new Map(), at + 900_000, null, at + 60_000, new Set(bound.values()));
      };
      if (source === "live turn") {
        expect(visible()[0]?.state).toBe("delivering");
        await settle(() => publishRuntimeView(structuredRuntimeView({
          turnId: responding.turnId ?? responding.operationId, text: "streaming reply",
        }, engine)));
        expect(readOutbox(card)[0]!.responseStartedAt).toBeNumber();
        expect(visible()).toHaveLength(1);
        await settle(() => publishReceipts([{ ...responding, status: "delivered", revision: 2 }]));
      }
      expect(visible()).toMatchObject([{ id, text, state: "delivered" }]);
      expect(nextDispatch(readOutbox(card))).toBeNull();
      expect(host.querySelector("[data-testid=composer-deliveries]")).toBeNull();
      expect(visible([{ ...row, submissionId: "another" }])).toHaveLength(1);
      expect([...transcriptEchoBindings(card, [row]).values()]).toEqual([id]);
      expect(visible([row])).toEqual([]);
      await settle(() => publishTranscriptEchoes(card, [row]));
      expect(visible()).toEqual([]);
      expect(nextDispatch(readOutbox(card))).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });
}

for (const engine of ["codex", "claude"] as const) {
  test.each(["raw", "projected", "second retry", "foreign", "unsettled", "echo first"])(
    engine + " fresh tab resolves a confirmed retry by its operation (%s)", async mode => {
      const card = "conv-quiet";
      const operationId = "original-operation";
      const id = "original-submission";
      const parent = mode === "second retry" ? terminalRetryOperationId(operationId) : operationId;
      const leaf = terminalRetryOperationId(parent);
      const attempt = {
        ...receipt({ operationId: leaf, idempotencyKey: "new-attempt", at: "2026-07-18T10:00:00.000Z" }),
        retryOfOperationId: parent, presentationOperationId: operationId, presentationRevision: 4,
      };
      const shown = mode === "raw" ? attempt : runtimePresentationReceipt(attempt);
      const calls: string[] = [];
      const record = { id: "operator-row", submissionId: id, text: "message" };
      const { promise, resolve } = Promise.withResolvers<Response>();
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (!String(input).startsWith("/api/runtime/operations/")) return Response.json({});
        calls.push((init?.method ?? "GET") + " " + String(input));
        return promise;
      }) as typeof fetch;
      publishReceipts([shown]);
      publishRuntimeView(structuredRuntimeView(null, engine));
      const { host, root } = await renderInto(<ConversationComposer file={{ ...file(1), engine }} />);
      try {
        expect(calls).toEqual(["GET /api/runtime/operations/" + leaf]);
        if (mode === "echo first") await settle(() => publishTranscriptEchoes(card, [record]));
        await settle(() => resolve(Response.json({ receipt: mode === "unsettled" ? attempt : receipt({
          operationId: leaf, idempotencyKey: id, conversationId: mode === "foreign" ? "another" : card,
          text: null, at: attempt.at,
        }) })));
        await settle(() => publishReceipts([shown]));
        const visible = () => visibleOutbox(readOutbox(card), new Map(), Date.parse(attempt.at) + 60_000);
        if (["unsettled", "foreign", "echo first"].includes(mode)) {
          expect(visible()).toEqual([]);
          return;
        }
        expect(visible()).toMatchObject([{ id, text: attempt.text, operationId: leaf, state: "delivered" }]);
        expect(host.querySelector("[data-testid=composer-deliveries]")).toBeNull();
        expect(nextDispatch(readOutbox(card))).toBeNull();
        await settle(() => publishTranscriptEchoes(card, [{ ...record, submissionId: "new-attempt" }]));
        expect(visible()).toHaveLength(1);
        await settle(() => publishTranscriptEchoes(card, [record]));
        expect(visible()).toEqual([]);
        expect(calls).toHaveLength(1);
      } finally { await act(async () => root.unmount()); }
    },
  );
}

test("visual acceptance: the delivery surfaces hold at desktop and 390px in both locales", async () => {
  /* No pixel browser in CI — acceptance is structural: the classes that carry
     the layout contract (truncation, wrap, touch hit areas) must be present at
     both widths, and success must stay quiet at both. */
  for (const [width, mobile] of [[1280, false], [390, true]] as const) {
    (dom as unknown as { innerWidth: number }).innerWidth = width;
    (dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
      matches: mobile && query.includes("max-width"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    });
    for (const locale of ["en", "uk"] as const) {
      setLocale(locale);
      mockTargets();
      publishReceipts([
        receipt({ operationId: `op-ok-${width}-${locale}`, status: "delivered", text: "довге доставлене повідомлення, яке мусить обрізатися крапками на вузькому екрані" }),
        receipt({ operationId: `op-bad-${width}-${locale}`, status: "failed", reason: "dead-host", text: "повідомлення, що не доїхало" }),
      ]);
      const { host, root } = await renderInto(<ConversationComposer file={file(1)} />);

      expect(host.querySelector("[data-delivery-echo], [data-testid=composer-deliveries]")).toBeNull();
      expect(host.textContent).not.toContain("довге доставлене повідомлення");

      // Failure: one disclosure whose row wraps actions under the text at 390px.
      const stack = host.querySelector("[data-runtime-receipt-stack]") as HTMLElement;
      const row = stack.querySelector("[data-receipt-message]")!.parentElement as HTMLElement;
      expect(row.className).toContain("flex-wrap");
      /* The chip beside the field names the state and the count, so the open
         list's header keeps the notice's cause for readers only (2026-10-12). */
      const cause = stack.querySelector("[data-delivery-notice-cause]") as HTMLElement;
      expect(cause.className).toContain("sr-only");
      const dismiss = stack.querySelector("[data-receipt-dismiss]") as HTMLElement;
      expect(dismiss.className).toContain("min-h-11");
      expect(dismiss.className).toContain("min-w-11");

      // The failed text renders exactly once — no duplicated badge layer.
      const failedMatches = host.querySelectorAll("[data-receipt-message]");
      expect(failedMatches).toHaveLength(1);
      await act(async () => root.unmount());
      sessionStorage.clear();
    }
  }
  // restore the shared harness matchMedia (desktop default)
  (dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });
});
