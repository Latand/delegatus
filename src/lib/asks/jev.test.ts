import { describe, expect, test } from "bun:test";

import { classifierText, JevError, jevFailureCostUsd, redactForClassifier } from "./jev";

/* What memory selection keeps of the retired «Asks you» classifier: the cost a
   failed call counts and the text that may leave the machine. */

describe("jev shared helpers", () => {
  test("what a failure counts against the cap: nothing for an error status, else the bill or the ceiling", () => {
    expect(jevFailureCostUsd(new JevError("http", "402", 402), 0.001)).toBe(0);
    expect(jevFailureCostUsd(new JevError("shape", "bad", 200, 0.00003), 0.001)).toBe(0.00003);
    expect(jevFailureCostUsd(new JevError("shape", "bad", 200), 0.001)).toBe(0.001);
    expect(jevFailureCostUsd(new JevError("timeout", "slow"), 0.001)).toBe(0.001);
    expect(jevFailureCostUsd(new JevError("network", "reset"), 0.001)).toBe(0.001);
    expect(jevFailureCostUsd(new Error("socket hang up"), 0.001)).toBe(0.001);
  });

  test("addresses and home paths are redacted before any text leaves the machine", () => {
    expect(redactForClassifier("Reach me at someone@example.com, or run /home/user/bin/deploy. Merge now?"))
      .toBe("Reach me at <email>, or run ~/bin/deploy. Merge now?");
  });

  test("a long message goes as its first 1,000 and last 3,000 characters", () => {
    const text = `${"head ".repeat(600)}${"tail ".repeat(600)}`.trim();
    const sent = classifierText(text);
    expect(sent.startsWith(`${text.slice(0, 1_000)} … `)).toBe(true);
    expect(sent.endsWith(text.slice(-3_000))).toBe(true);
    expect(sent.length).toBe(1_000 + 3 + 3_000);
  });
});
