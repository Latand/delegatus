import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { translate } from "@/lib/i18n";
import type { RuntimeSessionView } from "@/hooks/useRuntime";
import type { HostAxis, HostKind } from "./runtimeModel";

import { isDeadHostSession } from "./ConversationAttention";
import { AttentionCard } from "./AttentionCard";
import type { RuntimeAttention } from "./runtimeModel";

function rv(hostKind: HostKind, host: HostAxis): RuntimeSessionView {
  return { session: { hostKind, host } as RuntimeSessionView["session"], uiState: {} as RuntimeSessionView["uiState"], attentions: [], receipts: [], structuredControlsEnabled: true };
}

/* ------------------------------ isDeadHostSession ------------------------------ */

test("only a dead or unhosted axis archives the cards; a live host never does", () => {
  expect(isDeadHostSession(rv("claude-broker", "dead"))).toBe(true);
  expect(isDeadHostSession(rv("codex-app-server", "unhosted"))).toBe(true);
  expect(isDeadHostSession(rv("codex-app-server", "hosted"))).toBe(false);
  expect(isDeadHostSession(rv("codex-app-server", "recovering"))).toBe(false);
  expect(isDeadHostSession(null)).toBe(false);
});

/* ------------------------- archived attention cards (§5) ------------------------- */

function attention(overrides: Partial<RuntimeAttention> = {}): RuntimeAttention {
  return {
    id: "att_1", conversationId: "conv_a", kind: "approval", state: "open", unowned: false,
    createdAt: "2026-07-10T00:00:00.000Z", request: { command: "rm -rf build" },
    ...overrides,
  };
}

test("an archived attention card is dimmed, keeps the question, but removes the buttons", () => {
  const html = renderToStaticMarkup(
    <AttentionCard attention={attention()} onApprove={() => {}} onDeny={() => {}} archived />,
  );
  expect(html).toContain('data-attention-archived="true"');
  expect(html).toContain("opacity-60 saturate-50");
  // the request stays visible as history
  expect(html).toContain("rm -rf build");
  // …but the actionable buttons are gone (not merely disabled)
  expect(html).not.toContain(translate("en", "runtime.attention.approve"));
  expect(html).not.toContain(translate("en", "runtime.attention.deny"));
  // and the one-line expired caption is shown
  expect(html).toContain(translate("en", "deadHost.expiredCard"));
});

test("a live attention card still renders its approve/deny buttons", () => {
  const html = renderToStaticMarkup(<AttentionCard attention={attention()} onApprove={() => {}} onDeny={() => {}} />);
  expect(html).toContain(translate("en", "runtime.attention.approve"));
  expect(html).not.toContain(translate("en", "deadHost.expiredCard"));
});
