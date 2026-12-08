import { expect, test } from "bun:test";
import { ownerTurnDiagnostic, providerLimitDiagnostic } from "./diagnostic";

test("a provider account limit is recognised in a recorded owner-turn failure", () => {
  for (const reason of [
    "You've hit your session limit · resets 3pm",
    "You’ve reached your weekly limit",
    "Error: You've hit your usage limit. Try again at 4:10 PM.",
    "codex error: usage_limit_reached",
    "Claude AI usage limit reached|1764000000",
  ]) expect(providerLimitDiagnostic(ownerTurnDiagnostic("observation", reason))).toBe(true);
  expect(providerLimitDiagnostic({ ...ownerTurnDiagnostic("launch", "launch refused"), status: 429 })).toBe(true);
  expect(providerLimitDiagnostic(ownerTurnDiagnostic("observation", "delivery failed",
    [], { status: "failed", reason: "rateLimitExceeded" }))).toBe(true);
});

test("an ordinary failure, or a reply that only talks about limits, is not a provider limit", () => {
  for (const reason of [
    "fixture tool crashed",
    "Agent process failed",
    "the speed limit sign was missing from the report",
    "owner relay authorization revoked or execution deadline expired",
  ]) expect(providerLimitDiagnostic(ownerTurnDiagnostic("observation", reason))).toBe(false);
  expect(providerLimitDiagnostic(undefined)).toBe(false);
});
