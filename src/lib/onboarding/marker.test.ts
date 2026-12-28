import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, test } from "bun:test";

import { StateLockDeferredError, waitForStateLock } from "@/lib/state/lockWait";
import { applyOnboardingPatch, parseOnboardingPatch, readOnboardingMarker, resolveOnboardingMarker, writeLastHealth, writeOnboardingMarker } from "./marker";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-onboarding-marker-"));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const NOW = "2026-09-19T10:00:00.000Z";

test("an install that already holds Viewer state is marked existing-install and the guide stays shut", () => {
  const file = path.join(sandbox, "existing.json");
  const marker = resolveOnboardingMarker(() => true, () => NOW, file);
  expect(marker).toMatchObject({ dismissedAt: NOW, completedAt: null, reason: "existing-install" });
  expect(readOnboardingMarker(file)).toEqual(marker);
});

test("a first run leaves the marker absent, and a failed evidence read only hides the guide temporarily", () => {
  const file = path.join(sandbox, "first.json");
  expect(resolveOnboardingMarker(() => false, () => NOW, file)).toBeNull();
  expect(fs.existsSync(file)).toBe(false);
  const broken = path.join(sandbox, "broken-evidence.json");
  expect(resolveOnboardingMarker(() => { throw new Error("store unreadable"); }, () => NOW, broken)?.reason).toBe("existing-install");
  expect(resolveOnboardingMarker(() => false, () => NOW, broken)).toBeNull();
});

test.each([true, false])("a busy first read retries and respects a concurrent dismissal (%s)", async dismiss => {
  const file = path.join(sandbox, `busy-${dismiss}.json`);
  let first = true;
  const marker = await waitForStateLock("onboarding.read", () => resolveOnboardingMarker(() => {
    if (!first) return false;
    first = false;
    if (dismiss) writeOnboardingMarker(applyOnboardingPatch(null, { dismissed: true }, NOW), file);
    throw new StateLockDeferredError("roles.presence");
  }, () => NOW, file));
  expect(marker).toEqual(readOnboardingMarker(file));
  if (dismiss) expect(marker).toMatchObject({ dismissedAt: NOW, reason: null });
  else expect(marker).toBeNull();
});

test("a guide in progress is never re-decided, and a damaged marker reads as dismissed", () => {
  const file = path.join(sandbox, "progress.json");
  writeOnboardingMarker(applyOnboardingPatch(null, { steps: { engines: "done" } }, NOW), file);
  const marker = resolveOnboardingMarker(() => true, () => NOW, file);
  expect(marker).toMatchObject({ dismissedAt: null, reason: null, steps: { engines: "done", project: null, agents: null } });
  fs.writeFileSync(file, "{");
  expect(readOnboardingMarker(file)?.dismissedAt).not.toBeNull();
});

test("the health result round-trips, and every unusable shape reads as none at all", () => {
  const file = path.join(sandbox, "last-health.json");
  const written = writeLastHealth({ at: NOW, result: "failed", failedCode: "SEAT_UNREADABLE" }, file);
  expect(written.lastHealth).toEqual({ at: NOW, result: "failed", failedCode: "SEAT_UNREADABLE" });
  expect(readOnboardingMarker(file)?.lastHealth).toEqual({ at: NOW, result: "failed", failedCode: "SEAT_UNREADABLE" });
  /* A code the reader does not know is still a string it keeps; a missing one
     is null. Both are valid for a passed run. */
  expect(writeLastHealth({ at: NOW, result: "passed", failedCode: null }, file).lastHealth?.failedCode).toBeNull();
  /* Writing the result never disturbs what the guide already recorded. */
  writeOnboardingMarker(applyOnboardingPatch(readOnboardingMarker(file), { steps: { check: "done" } }, NOW), file);
  expect(writeLastHealth({ at: NOW, result: "stopped", failedCode: null }, file).steps.check).toBe("done");

  /* Each rejection branch, written straight into the marker on disk. */
  const marker = readOnboardingMarker(file)!;
  const stored = (lastHealth: unknown) => {
    fs.writeFileSync(file, JSON.stringify({ ...marker, lastHealth }) + "\n", "utf8");
    return readOnboardingMarker(file)?.lastHealth ?? null;
  };
  expect(stored({ at: NOW, result: "passed", failedCode: null })).toEqual({ at: NOW, result: "passed", failedCode: null });
  expect(stored(null)).toBeNull();
  expect(stored(["passed"])).toBeNull();
  expect(stored({ at: NOW, result: "cancelled", failedCode: null })).toBeNull();
  expect(stored({ at: "not a time", result: "passed", failedCode: null })).toBeNull();
  expect(stored({ result: "passed", failedCode: null })).toBeNull();
  /* A failedCode of the wrong type is dropped without losing the result. */
  expect(stored({ at: NOW, result: "failed", failedCode: 7 })).toEqual({ at: NOW, result: "failed", failedCode: null });
  /* And none of it disturbs the rest of the marker. */
  expect(readOnboardingMarker(file)?.steps.check).toBe("done");
});

test("patches are validated and applied", () => {
  expect(parseOnboardingPatch({ completed: true, steps: { agents: "done" } })).toEqual({ completed: true, steps: { agents: "done" } });
  expect(parseOnboardingPatch({ steps: { welcome: "done" } })).toBe("unknown step: welcome");
  expect(parseOnboardingPatch({ dismissed: false })).toBe("dismissed must be true");
  expect(parseOnboardingPatch({ extra: 1 })).toBe("unknown field: extra");
  expect(applyOnboardingPatch(null, { dismissed: true }, NOW)).toMatchObject({ dismissedAt: NOW, completedAt: null });
});

test("#2166: the guide's seven step ids round-trip, a six-step marker reads the new ids as not visited and drops the Tour", () => {
  const file = path.join(sandbox, "seven-steps.json");
  const patch = parseOnboardingPatch({ steps: { engines: "done", project: "done", orchestrator: null, agents: "done", phone: "skipped", voice: "done", check: null } });
  expect(typeof patch).toBe("object");
  writeOnboardingMarker(applyOnboardingPatch(null, patch as Exclude<typeof patch, string>, NOW), file);
  /* A marker written before the optional Telegram step (docs/design/orchestrator-reports.md §5.6) reads it as not visited. */
  expect(readOnboardingMarker(file)?.steps).toEqual({ engines: "done", project: "done", telegram: null, orchestrator: null, agents: "done", memory: null, phone: "skipped", voice: "done", check: null, relay: null });

  const old = path.join(sandbox, "six-steps.json");
  fs.writeFileSync(old, JSON.stringify({ schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, steps: { engines: "done", agents: "done", phone: "skipped", voice: null, tour: "done", check: null }, lastHealth: null }));
  const read = readOnboardingMarker(old);
  expect(read?.steps).toEqual({ engines: "done", project: null, telegram: null, orchestrator: null, agents: "done", memory: null, phone: "skipped", voice: null, check: null, relay: null });
  expect(read?.walk).toBeNull();

  /* A tab still on the six-step guide may send the Tour's id; it is dropped. */
  expect(parseOnboardingPatch({ steps: { tour: "done", engines: "done" } })).toEqual({ steps: { engines: "done" } });
});

test("#2166: the walk field is validated, written once finished or skipped, and survives other patches", () => {
  expect(parseOnboardingPatch({ walk: "skipped" })).toEqual({ walk: "skipped" });
  expect(parseOnboardingPatch({ walk: null })).toBe("walk must be done or skipped");
  expect(parseOnboardingPatch({ walk: "started" })).toBe("walk must be done or skipped");
  const file = path.join(sandbox, "walk.json");
  writeOnboardingMarker(applyOnboardingPatch(null, { walk: "done" }, NOW), file);
  expect(readOnboardingMarker(file)?.walk).toBe("done");
  writeOnboardingMarker(applyOnboardingPatch(readOnboardingMarker(file), { steps: { project: "done" } }, NOW), file);
  expect(readOnboardingMarker(file)).toMatchObject({ walk: "done", steps: { project: "done" } });
  fs.writeFileSync(file, JSON.stringify({ ...readOnboardingMarker(file), walk: "sometimes" }));
  expect(readOnboardingMarker(file)?.walk).toBeNull();
});

test("the inherited-state acknowledgement is its own field: validated, kept once, and independent of the guide's verdict", () => {
  expect(parseOnboardingPatch({ legacyNoticeAcknowledged: true })).toEqual({ legacyNoticeAcknowledged: true });
  expect(parseOnboardingPatch({ legacyNoticeAcknowledged: false })).toBe("legacyNoticeAcknowledged must be true");
  const file = path.join(sandbox, "legacy-notice.json");
  const upgrade = { ...applyOnboardingPatch(null, {}, NOW), dismissedAt: NOW, reason: "existing-install" as const };
  writeOnboardingMarker(upgrade, file);
  writeOnboardingMarker(applyOnboardingPatch(readOnboardingMarker(file), { legacyNoticeAcknowledged: true }, "2026-10-02T00:00:00.000Z"), file);
  /* The upgrade marker's own fields are untouched. */
  expect(readOnboardingMarker(file)).toEqual({ ...upgrade, legacyNoticeAckedAt: "2026-10-02T00:00:00.000Z" });
  writeOnboardingMarker(applyOnboardingPatch(readOnboardingMarker(file), { legacyNoticeAcknowledged: true }, "2026-10-09T00:00:00.000Z"), file);
  expect(readOnboardingMarker(file)?.legacyNoticeAckedAt).toBe("2026-10-02T00:00:00.000Z");
  /* A marker written before the field reads as not acknowledged. */
  fs.writeFileSync(file, JSON.stringify({ ...upgrade, legacyNoticeAckedAt: undefined }));
  expect(readOnboardingMarker(file)?.legacyNoticeAckedAt).toBeNull();
});
