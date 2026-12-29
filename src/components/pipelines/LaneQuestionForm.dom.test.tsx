import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { PipelinePorts, PipelineRead, PipelineWriteResult } from "@/components/kanban/pipelinePorts";
import type { PatchPipelineRequest, Pipeline } from "@/lib/pipelines/types";

/*
 * The lane question's answer form (#5088) over fake pipeline ports: what it
 * reads, what it sends, and what it says for each answer the route can give.
 * The engine's own fences are exercised in `src/lib/pipelines/resolveDecision.test.ts`.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLTextAreaElement: dom.HTMLTextAreaElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { setLocale, translate } = await import("@/lib/i18n");
const { LaneAnswerDeliveryLine, LaneQuestionForm, resetLaneQuestionDraftsForTests } = await import("./LaneQuestionForm");
const { laneQuestion } = await import("./laneQuestion");

const REVISION = "a".repeat(64);
const QUESTION = "Ship the installer unsigned for now?\nI recommend yes; the other option waits for the certificate.";

function parked(extra: Partial<Pipeline> = {}): Pipeline {
  return {
    id: "pl-installer", project: "viewer", state: "needs_decision", stateDetail: null,
    cursor: { stageId: "build", state: "needs_decision" },
    stages: [{ id: "build", kind: "run", next: null }],
    runs: [{ stageId: "build", attempts: [{
      n: 1, state: "needs_decision", completedAt: "2026-12-14T23:35:01.000Z",
      verdict: { status: "needs_decision", findings: [] }, report: { summary: QUESTION }, output: null,
    }] }],
    ...extra,
  } as unknown as Pipeline;
}

interface Port extends PipelinePorts {
  reads: string[];
  patches: PatchPipelineRequest[];
  refreshes: number;
}

function ports(reads: Array<PipelineRead | null>, writes: PipelineWriteResult[]): Port {
  const port: Port = {
    reads: [], patches: [], refreshes: 0,
    read: async (id) => { port.reads.push(id); return reads.length > 1 ? reads.shift()! : reads[0] ?? null; },
    patch: async (_id, body) => { port.patches.push(body); return writes.shift() ?? { ok: false, status: 0, error: "no answer", unknown: true }; },
    refresh: () => { port.refreshes += 1; },
  };
  return port;
}

const read = (pipeline: Pipeline, revision: string | null = REVISION): PipelineRead => ({ pipeline, stageDigests: {}, revision });

let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => {
  setLocale("uk");
  resetLaneQuestionDraftsForTests();
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T & Element>(selector) as (T & HTMLElement) | null;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

async function mount(port: PipelinePorts, pipeline = parked()) {
  const question = laneQuestion(pipeline)!;
  root = createRoot(host);
  await act(async () => root!.render(<LaneQuestionForm question={question} stageName="Збирач" ports={port} />));
  await settle();
}

async function type(value: string) {
  const field = $<HTMLTextAreaElement>("[data-lane-question-field]")!;
  Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
  await act(async () => { field.dispatchEvent(new dom.Event("input", { bubbles: true }) as never); });
}

async function press(selector: string) {
  const button = $<HTMLButtonElement>(selector);
  if (!button) throw new Error(`no ${selector}`);
  await act(async () => button.click());
  await settle();
}

const sendButton = () => $<HTMLButtonElement>("[data-lane-question-send]")!;
const note = () => $("[data-lane-question-note]");

test("the question leads with its status, keeps the stage id in the tooltip and sends the fenced answer", async () => {
  const port = ports([read(parked())], [{ ok: true, pipeline: parked({ state: "running" }) }]);
  await mount(port);
  const status = $("[data-lane-question-status]")!;
  expect(status.textContent).toBe("Чекає вашої відповіді");
  expect(status.getAttribute("title")).toBe("Етап build · спроба 1");
  expect($("[data-lane-question-text]")!.textContent).toBe(QUESTION);
  expect(port.reads).toEqual(["pl-installer"]);
  /* Nothing to send before there is an answer. */
  expect(sendButton().disabled).toBe(true);
  await type("Так, без підпису.");
  expect(sendButton().disabled).toBe(false);
  expect(sendButton().textContent).toBe("Відповісти");
  await press("[data-lane-question-send]");
  expect(port.patches).toHaveLength(1);
  const body = port.patches[0]! as PatchPipelineRequest & { clientRequestId: string };
  expect({ ...body, clientRequestId: body.clientRequestId.startsWith("board-answer-") }).toEqual({
    action: "resolve-decision", clientRequestId: true, answer: "Так, без підпису.",
    expectedStageId: "build", expectedAttempt: 1, expectedRevision: REVISION,
  });
  expect($("[data-lane-question]")!.getAttribute("data-lane-question-phase")).toBe("sent");
  expect(note()!.textContent).toBe("Відповідь прийнято · Збирач перезапуститься з нею");
  expect($("[data-lane-question-field]")).toBeNull();
});

test("a stale revision is refused with a refresh that reads the lane again and keeps the typed answer", async () => {
  const port = ports([read(parked()), read(parked(), "b".repeat(64))], [
    { ok: false, status: 409, error: "the pipeline changed since it was read; read it again before answering", code: "STAGE_CHANGED", field: "expectedRevision" },
    { ok: true, pipeline: parked({ state: "running" }) },
  ]);
  await mount(port);
  await type("Так.");
  await press("[data-lane-question-send]");
  expect(note()!.getAttribute("role")).toBe("alert");
  expect(note()!.textContent).toBe(translate("uk", "laneQuestion.stale"));
  /* A refused revision is never resent from the same read. */
  expect(sendButton().disabled).toBe(true);
  await press("[data-lane-question-refresh]");
  expect(port.refreshes).toBe(1);
  expect(port.reads).toHaveLength(2);
  expect($<HTMLTextAreaElement>("[data-lane-question-field]")!.value).toBe("Так.");
  expect(note()).toBeNull();
  await press("[data-lane-question-send]");
  expect(port.patches.map((patch) => patch.expectedRevision)).toEqual([REVISION, "b".repeat(64)]);
  /* The refused key took no effect, so the next answer is a new request. */
  expect(port.patches[1]!.clientRequestId).not.toBe(port.patches[0]!.clientRequestId);
});

test("a write with no answer is resent with the same request id and fences, even after the form remounts", async () => {
  const port = ports([read(parked())], [
    { ok: false, status: 0, error: "network down", unknown: true },
    { ok: false, status: 0, error: "network down", unknown: true },
    { ok: true, pipeline: parked({ state: "running" }) },
  ]);
  await mount(port);
  await type("Так.");
  await press("[data-lane-question-send]");
  expect(note()!.textContent).toBe("Невідомо, чи відповідь дійшла · відповіді не надійшло. Повторне надсилання не створить другої відповіді.");
  /* The transport's own English words stay in the tooltip. */
  expect(note()!.getAttribute("title")).toBe("network down");
  expect($<HTMLTextAreaElement>("[data-lane-question-field]")!.disabled).toBe(true);
  await press("[data-lane-question-resend]");
  /* The card closes and opens again: the pending request survives it. */
  await act(async () => root!.unmount());
  root = null;
  await mount(port);
  expect(note()!.textContent).toBe(translate("uk", "laneQuestion.unknownEarlier"));
  expect(note()!.hasAttribute("title")).toBe(false);
  await press("[data-lane-question-resend]");
  expect(port.patches).toHaveLength(3);
  expect(new Set(port.patches.map((patch) => JSON.stringify(patch))).size).toBe(1);
  expect($("[data-lane-question]")!.getAttribute("data-lane-question-phase")).toBe("sent");
});

test("an explained refusal says why and lets the operator send again", async () => {
  const port = ports([read(parked())], [
    { ok: false, status: 409, error: "the original stage activation is still reconciling" },
    { ok: true, pipeline: parked({ state: "running" }) },
  ]);
  await mount(port);
  await type("Ні.");
  await press("[data-lane-question-send]");
  /* The line stays Ukrainian; the engine's English reason is its tooltip. */
  expect(note()!.textContent).toBe("Відповідь не прийнято · лінія її відхилила, причина в підказці");
  expect(note()!.getAttribute("title")).toBe("the original stage activation is still reconciling");
  expect(sendButton().disabled).toBe(false);
  await press("[data-lane-question-send]");
  expect(port.patches).toHaveLength(2);
});

test("a lane that moved on, or cannot be read, sends nothing and offers a refresh", async () => {
  const movedPort = ports([read(parked({ state: "running" }))], []);
  await mount(movedPort);
  await type("Так.");
  expect(note()!.textContent).toBe("Питання вже не чекає · лінія пішла далі");
  expect(sendButton().disabled).toBe(true);
  expect($("[data-lane-question-refresh]")).not.toBeNull();
  await act(async () => root!.unmount());
  root = null;
  resetLaneQuestionDraftsForTests();
  const unreadPort = ports([null], []);
  await mount(unreadPort);
  await type("Так.");
  expect(note()!.textContent).toBe("Не вдалося прочитати лінію · відповідь поки не можна надіслати");
  expect(sendButton().disabled).toBe(true);
  expect(movedPort.patches.length + unreadPort.patches.length).toBe(0);
});

test("an accepted answer says it waits for its stage, then that the stage is starting with it", async () => {
  const answered = (state: string) => parked({
    state: "running",
    cursor: { stageId: "build", state: "pending" } as Pipeline["cursor"],
    decisionAnswers: [{ clientRequestId: "board-answer-1", expectedRevision: REVISION, stageId: "build", attempt: 1, nextAttempt: 2, question: QUESTION, answer: "Так.", actor: { kind: "operator" }, at: "2026-12-14T23:38:00.000Z" }],
    runs: [{ stageId: "build", attempts: [parked().runs[0]!.attempts[0]!, { n: 2, state, decisionAnswerId: "board-answer-1" }] }] as unknown as Pipeline["runs"],
  });
  root = createRoot(host);
  await act(async () => root!.render(<LaneAnswerDeliveryLine pipeline={answered("pending")} nameOf={() => "Збирач"} />));
  const line = $("[data-lane-answer-delivery]")!;
  expect(line.textContent).toBe("Відповідь чекає запуску · Збирач ще не запустився");
  expect(line.getAttribute("title")).toBe("Запит board-answer-1 · спроба 2");
  await act(async () => root!.render(<LaneAnswerDeliveryLine pipeline={answered("spawning")} nameOf={() => "Збирач"} />));
  expect($("[data-lane-answer-delivery]")!.textContent).toBe("Відповідь доставляється · Збирач запускається з нею");
  await act(async () => root!.render(<LaneAnswerDeliveryLine pipeline={answered("running")} nameOf={() => "Збирач"} />));
  expect($("[data-lane-answer-delivery]")).toBeNull();
});

test("the form uses the guard for the displayed question", async () => {
  const decisionRevision = "d".repeat(64);
  const port = ports([{ ...read(parked()), decisionRevision }], []);
  await mount(port);
  await type("Yes");
  await press("[data-lane-question-send]");
  expect(port.patches[0]?.expectedRevision).toBe(decisionRevision);
});

test("a replacement question on the same attempt cannot receive the displayed question's answer", async () => {
  const changed = parked();
  changed.runs[0]!.attempts[0]!.report!.summary = "Wait for the certificate?";
  const port = ports([read(changed)], []);
  await mount(port);
  await type("Yes");
  expect(sendButton().disabled).toBe(true);
  expect(port.patches).toEqual([]);
});
