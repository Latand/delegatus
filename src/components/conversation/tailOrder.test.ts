import { describe, expect, test } from "bun:test";

import { CONVERSATION_TAIL_ORDER, orderedConversationTail } from "./tailOrder";

/*
 * P1#3 (round-1 review), ordering arm — proven with a stable pure helper instead
 * of a process-global module-mocked LogFeed render. LogFeed renders its window
 * tail strictly in the order this helper returns, so asserting the order here
 * enforces prompt → reply chronology at the source.
 */

describe("orderedConversationTail", () => {
  test("the streaming assistant delta always renders AFTER the operator's pending prompt", () => {
    const order = orderedConversationTail({ launch: false, outbox: true, delta: true, waiting: false });
    expect(order).toEqual(["outbox", "delta"]);
    expect(order.indexOf("outbox")).toBeLessThan(order.indexOf("delta"));
  });

  test("during launch the status chips lead, then the prompt, then the reply", () => {
    expect(orderedConversationTail({ launch: true, outbox: true, delta: true, waiting: false }))
      .toEqual(["launch", "outbox", "delta"]);
  });

  test("only present sections render, in canonical order", () => {
    expect(orderedConversationTail({ launch: true, outbox: false, delta: false, waiting: false })).toEqual(["launch"]);
    expect(orderedConversationTail({ launch: false, outbox: false, delta: true, waiting: false })).toEqual(["delta"]);
    expect(orderedConversationTail({ launch: false, outbox: false, delta: false, waiting: false })).toEqual([]);
  });

  test("a message waiting for the running turn stands under the work it waits for", () => {
    expect(CONVERSATION_TAIL_ORDER).toEqual(["launch", "outbox", "delta", "waiting"]);
  });
});
