import { expect, test } from "bun:test";

import type { DurableQuotaObservation } from "./migration/contracts";
import type { AccountProjectBinding } from "./projectBindings";
import { selectProjectAccount } from "./projectSelection";
import { accountQuotaVerdict, selectHeadlessAccount } from "./headlessSelection";

const NOW = Date.parse("2026-08-30T10:00:00.000Z");
const ATLAS = "project-atlas";
const RESERVED = "acct-reserved";
const SPARE = "acct-spare";

const ACCOUNTS = [
  { id: RESERVED, authPresent: true },
  { id: SPARE, authPresent: true },
];

test.each(["session", "weekly", "tier"] as const)("Claude selection and stage guard agree at 99 and 100 percent in the %s window", window => {
  const reset = Math.floor(NOW / 1000) + 3600;
  for (const age of [1000, 600_000]) {
    for (const usedPercent of [99, 100]) {
      const sample = observation(RESERVED, 0, reset);
      sample.observedAt = sample.authCheckedAt = new Date(NOW - age).toISOString();
      const governing = { usedPercent, resetsAt: reset };
      if (window === "tier") sample.limits!.tiers = [{ ...governing, tier: "fable" }];
      else sample.limits![window] = governing;
      const observations = [sample, observation(SPARE, 12, reset)];
      const input = { project: ATLAS, engine: "claude" as const, model: "fable", accounts: ACCOUNTS,
        observations, bindings: [], preferredId: RESERVED, now: NOW };
      // The production stage guard classifies a singleton using this same
      // observation, model and clock; its hold retains the quota verdict.
      const guarded = selectHeadlessAccount([ACCOUNTS[0]!], observations, RESERVED, [], NOW, input.model);
      const quota = accountQuotaVerdict(observations, RESERVED, NOW, input.model);
      expect(guarded.kind === "exhausted").toBe(usedPercent === 100);
      expect(quota).toEqual({ capacity: usedPercent === 100 ? "exhausted" : age === 1000 ? "available" : "unknown",
        resetsAt: usedPercent === 100 ? reset : null, observedAt: sample.observedAt });
      expect(selectProjectAccount({ ...input, accounts: [ACCOUNTS[0]!] })).toEqual(usedPercent === 100
        ? { kind: "exhausted", resetsAt: reset, allowedAccountIds: [RESERVED] }
        : { kind: "available", accountId: RESERVED });
      expect(selectProjectAccount(input)).toEqual(selectProjectAccount({ ...input, accounts: [ACCOUNTS[0]!] }));
      expect(accountQuotaVerdict(observations, SPARE, NOW, input.model).capacity).toBe("available");
    }
  }
});

test("a Claude stage selected at 99 percent is guarded only after a newer reading crosses 100 percent", () => {
  const reset = Math.floor(NOW / 1000) + 3600;
  const launchSample = observation(RESERVED, 0, reset);
  launchSample.limits!.weekly = { usedPercent: 99, resetsAt: reset };
  const launch = { project: ATLAS, engine: "claude" as const, model: "fable", accounts: ACCOUNTS,
    observations: [launchSample], bindings: [], preferredId: RESERVED, now: NOW };
  expect(selectProjectAccount(launch)).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectHeadlessAccount([ACCOUNTS[0]!], launch.observations, RESERVED, [], NOW, launch.model).kind).toBe("available");

  const later = NOW + 120_000;
  const spent = structuredClone(launchSample);
  spent.observedAt = spent.authCheckedAt = new Date(later).toISOString();
  spent.limits!.capturedAt = later / 1000;
  spent.limits!.weekly!.usedPercent = 100;
  const observations = [spent, observation(SPARE, 12, reset)];
  expect(selectHeadlessAccount([ACCOUNTS[0]!], observations, RESERVED, [], later, launch.model))
    .toEqual({ kind: "exhausted", resetsAt: reset });
  expect(accountQuotaVerdict(observations, RESERVED, later, launch.model))
    .toEqual({ capacity: "exhausted", resetsAt: reset, observedAt: spent.observedAt });
  expect(selectProjectAccount({ ...launch, observations, now: later })).toMatchObject({ kind: "exhausted", resetsAt: reset });
  // Re-reading the launch snapshot still admits the original selection.
  expect(selectProjectAccount(launch)).toEqual({ kind: "available", accountId: RESERVED });
});

test.each(["session", "weekly", "tier"] as const)("Claude %s exhaustion survives stale observation and auth clocks until reset", window => {
  const reset = Math.floor(NOW / 1_000) + 3600;
  const sample = observation(RESERVED, 0);
  sample.observedAt = sample.authCheckedAt = new Date(NOW - 10 * 60_000).toISOString();
  const spent = { usedPercent: 100, resetsAt: reset };
  if (window === "tier") sample.limits!.tiers = [{ ...spent, tier: "fable" }];
  else sample.limits![window] = spent;
  const request = { project: ATLAS, engine: "claude" as const, model: "fable", accounts: ACCOUNTS,
    observations: [sample], bindings: [], preferredId: RESERVED, now: NOW };
  expect(selectProjectAccount(request)).toMatchObject({ kind: "exhausted", resetsAt: reset });
  expect(selectProjectAccount({ ...request, requestedId: RESERVED })).toMatchObject({ kind: "exhausted", resetsAt: reset });
  expect(selectProjectAccount({ ...request, accounts: [ACCOUNTS[0]!] })).toMatchObject({ kind: "exhausted", resetsAt: reset });
  expect(selectProjectAccount({ ...request, now: reset * 1000 })).toEqual({ kind: "available", accountId: RESERVED });
  if (window === "tier") expect(selectProjectAccount({ ...request, model: "opus" })).toEqual({ kind: "available", accountId: RESERVED });
});

test("all allowed stale Claude windows spent report the selected reset", () => {
  const reset = Math.floor(NOW / 1000) + 3600;
  const observations = [observation(RESERVED, 100, reset + 3600), observation(SPARE, 100, reset)];
  for (const item of observations) item.observedAt = item.authCheckedAt = new Date(NOW - 600_000).toISOString();
  expect(selectProjectAccount({ project: ATLAS, engine: "claude", accounts: ACCOUNTS, observations, bindings: [], now: NOW }))
    .toEqual({ kind: "exhausted", resetsAt: reset + 3600, allowedAccountIds: [RESERVED] });
});

test.each([1000, 600_000])("a spent Claude primary remains selected with an allowed fallback, observation age %i", age => {
  const reset = Math.floor(NOW / 1000) + 3600;
  const sample = observation(RESERVED, 100, reset);
  sample.observedAt = sample.authCheckedAt = new Date(NOW - age).toISOString();
  const input = { project: ATLAS, engine: "claude" as const, accounts: [...ACCOUNTS, { id: "account-outside", authPresent: true }],
    observations: [sample, observation(SPARE, 31), observation("account-outside", 0)],
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], preferredId: RESERVED, now: NOW };
  expect(selectProjectAccount(input)).toEqual(selectProjectAccount({ ...input, accounts: [ACCOUNTS[0]!] }));
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED)] })).toMatchObject({ kind: "exhausted", resetsAt: reset });
  expect(selectProjectAccount({ ...input, requestedId: RESERVED })).toMatchObject({ kind: "exhausted", resetsAt: reset });
});

test.each([1000, 600_000])("a Claude spent window is eligible after its reset, observation age %i", age => {
  const sample = observation(RESERVED, 100, Math.floor(NOW / 1000) - 1);
  sample.observedAt = sample.authCheckedAt = new Date(NOW - age).toISOString();
  expect(selectProjectAccount({ project: ATLAS, engine: "claude", accounts: [ACCOUNTS[0]!], observations: [sample],
    bindings: [], now: NOW })).toEqual({ kind: "available", accountId: RESERVED });
});

test("a fresh Claude 100% reading taken after its reset remains exhausted", () => {
  const reset = Math.floor(NOW / 1000) - 60;
  const sample = observation(RESERVED, 100, reset);
  sample.observedAt = sample.authCheckedAt = new Date(NOW).toISOString();
  sample.limits!.capturedAt = Math.floor(NOW / 1000);
  expect(selectProjectAccount({ project: ATLAS, engine: "claude", accounts: [ACCOUNTS[0]!], observations: [sample], bindings: [], now: NOW }))
    .toMatchObject({ kind: "exhausted", resetsAt: null });
});

test.each(["cache", "transcript"] as const)("a carried Claude spent window remains bounded by its reset, source %s", source => {
  const reset = Math.floor(NOW / 1000) + 3600;
  const sample = observation(RESERVED, 100, reset);
  sample.observedAt = sample.authCheckedAt = new Date(NOW - 600_000).toISOString();
  sample.provenance = { source, reason: "carried reading", staleSince: sample.observedAt };
  const input = { project: ATLAS, engine: "claude" as const, accounts: [ACCOUNTS[0]!], observations: [sample], bindings: [], now: NOW };
  expect(selectProjectAccount(input)).toMatchObject({ kind: "exhausted", resetsAt: reset });
  expect(selectProjectAccount({ ...input, now: reset * 1000 })).toEqual({ kind: "available", accountId: RESERVED });
});

function observation(accountId: string, usedPercent: number, resetsAt: number | null = null): DurableQuotaObservation {
  return {
    engine: "claude",
    accountId,
    authenticated: true,
    authCheckedAt: new Date(NOW - 1_000).toISOString(),
    limits: {
      session: { usedPercent, resetsAt },
      weekly: null,
      plan: "max",
      capturedAt: Math.floor((NOW - 1_000) / 1_000),
    },
    provenance: { source: "live", reason: null, staleSince: null },
    observedAt: new Date(NOW - 1_000).toISOString(),
    bootId: "boot-1279-selection",
  };
}

function binding(accountId: string, project = ATLAS): AccountProjectBinding {
  return { engine: "claude", accountId, project, createdAt: new Date(NOW - 60_000).toISOString() };
}

test("unbound and bound unpinned work keep the configured account despite earlier resets elsewhere", () => {
  const reset = Math.floor(NOW / 1_000) + 86_400;
  const input = { project: ATLAS, engine: "claude" as const, accounts: ACCOUNTS,
    observations: [observation(RESERVED, 10, reset + 86_400), observation(SPARE, 50, reset)],
    preferredId: RESERVED, now: NOW };
  for (const bindings of [[], [binding(RESERVED), binding(SPARE)]]) {
    for (const unbound of ["engine-default", "capacity"] as const) {
      expect(selectProjectAccount({ ...input, bindings, unbound })).toEqual({ kind: "available", accountId: RESERVED });
      expect(selectProjectAccount({ ...input, bindings, unbound, requestedId: RESERVED })).toEqual({ kind: "available", accountId: RESERVED });
    }
  }
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED)] })).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED)], requestedId: SPARE })).toEqual({
    kind: "not_allowed", accountId: SPARE, allowedAccountIds: [RESERVED],
  });
});


test("a bound project draws only from its allowed set, whatever the routing prefers", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 40), observation(SPARE, 0)],
    bindings: [binding(RESERVED)],
    /* Routing points at the account with the most headroom, and it is outside
       the set: the preference orders candidates, it does not widen them. */
    preferredId: SPARE,
    now: NOW,
  })).toEqual({ kind: "available", accountId: RESERVED });
});

test("a stage naming an account the project forbids is refused, never reseated", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 10)],
    bindings: [binding(RESERVED)],
    requestedId: SPARE,
    now: NOW,
  })).toEqual({ kind: "not_allowed", accountId: SPARE, allowedAccountIds: [RESERVED] });
});

test("a stage naming an allowed account gets it", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 90)],
    bindings: [binding(RESERVED), binding(SPARE)],
    requestedId: RESERVED,
    now: NOW,
  })).toEqual({ kind: "available", accountId: RESERVED });
});

/* The acceptance regression, exactly as stated: one project bound to one
   account, that account throttled, an unbound account idle. No switch happens,
   and the refusal is reported. */
test("every allowed account throttled is reported, and the idle unbound account is never chosen", () => {
  const resetsAt = Math.floor(NOW / 1_000) + 1_800;
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 100, resetsAt), observation(SPARE, 0)],
    bindings: [binding(RESERVED)],
    preferredId: RESERVED,
    now: NOW,
  })).toEqual({ kind: "exhausted", resetsAt, allowedAccountIds: [RESERVED] });

  expect(selectProjectAccount({ project: ATLAS, engine: "claude", accounts: ACCOUNTS,
    observations: [observation(RESERVED, 100, resetsAt), observation(SPARE, 0)],
    bindings: [], preferredId: RESERVED, now: NOW })).toEqual({ kind: "exhausted", resetsAt, allowedAccountIds: [RESERVED] });
});

test("a project bound to an account the catalog no longer holds refuses instead of falling back", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(SPARE, 5)],
    bindings: [binding("acct-retired")],
    preferredId: SPARE,
    now: NOW,
  })).toEqual({ kind: "unavailable", allowedAccountIds: ["acct-retired"] });
});

test.each(["claude", "codex"] as const)("automatic %s recovery target requires current capacity without substituting another account", engine => {
  const request = { project: ATLAS, engine, accounts: ACCOUNTS,
    observations: [{ ...observation(RESERVED, 100, Math.floor(NOW / 1000) + 3600), engine },
      { ...observation(SPARE, 10), engine }],
    bindings: [binding(RESERVED), binding(SPARE)].map(item => ({ ...item, engine })),
    requestedId: RESERVED, requireCapacity: true, now: NOW };
  expect(selectProjectAccount(request)).toEqual({ kind: "exhausted", resetsAt: Math.floor(NOW / 1000) + 3600,
    allowedAccountIds: [RESERVED] });
  expect(selectProjectAccount({ ...request, bindings: [] }).kind).toBe("exhausted");
  expect(selectProjectAccount({ ...request, requireCapacity: false }).kind).toBe("exhausted");
  expect(selectProjectAccount({ ...request, observations: [{ ...observation(RESERVED, 25), engine }] }))
    .toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...request, unavailableIds: [RESERVED] }).kind).toBe("unavailable");
  expect(selectProjectAccount({ ...request, bindings: [{ ...binding(SPARE), engine }] }).kind).toBe("not_allowed");
});

test("seat replacement requires subscription capacity even with approval to spend credits", () => {
  const reset = NOW / 1000 + 3600;
  const spent = { ...observation(RESERVED, 100, reset), engine: "codex" as const };
  const paid = (id: string) => id === RESERVED;
  expect(selectHeadlessAccount([ACCOUNTS[0]!], [spent], RESERVED, [], NOW, null, paid))
    .toEqual({ kind: "available", accountId: RESERVED });
  expect(selectHeadlessAccount([ACCOUNTS[0]!], [spent], RESERVED, [], NOW, null, paid, "seat-recovery"))
    .toEqual({ kind: "exhausted", resetsAt: reset });
});

/* Accounts the operator hid («Сховати»): never chosen for new work, whoever asks. */
test.each(["claude", "codex"] as const)("a hidden %s account is never the preferred, the primary or the fallback choice", engine => {
  const observations = [{ ...observation(RESERVED, 5), engine }, { ...observation(SPARE, 5), engine }];
  const base = { project: ATLAS, engine, accounts: ACCOUNTS, observations, now: NOW };
  /* Unbound: the routed account stands until it is hidden. */
  expect(selectProjectAccount({ ...base, bindings: [], preferredId: RESERVED, inactiveIds: [] }))
    .toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...base, bindings: [], preferredId: RESERVED, inactiveIds: [RESERVED] }))
    .toEqual({ kind: "available", accountId: SPARE });
  /* Bound: a hidden primary hands work to the fallback; a hidden fallback is never reached. */
  const bindings = [{ ...binding(RESERVED), engine }, { ...binding(SPARE), engine, fallback: true }];
  expect(selectProjectAccount({ ...base, bindings, inactiveIds: [] })).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...base, bindings, inactiveIds: [RESERVED] })).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...base, bindings, inactiveIds: [RESERVED, SPARE] }))
    .toEqual({ kind: "unavailable", allowedAccountIds: [] });
  /* Every account hidden: nothing is available, and no hidden id is reported as consulted. */
  expect(selectProjectAccount({ ...base, bindings: [], inactiveIds: [RESERVED, SPARE] }))
    .toEqual({ kind: "unavailable", allowedAccountIds: [] });
});

test.each(["explicit", "fenced"] as const)("a %s choice naming a hidden account is refused as inactive, never substituted", requestedChoice => {
  const input = { project: ATLAS, engine: "claude" as const, accounts: ACCOUNTS, observations: [observation(RESERVED, 5), observation(SPARE, 5)], now: NOW };
  expect(selectProjectAccount({ ...input, bindings: [], requestedId: SPARE, requestedChoice, inactiveIds: [SPARE] }))
    .toEqual({ kind: "inactive", accountId: SPARE, allowedAccountIds: [] });
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED), binding(SPARE)], requestedId: SPARE, requestedChoice, requireCapacity: true, inactiveIds: [SPARE] }))
    .toEqual({ kind: "inactive", accountId: SPARE, allowedAccountIds: [RESERVED, SPARE] });
  /* Shown again, the same choice is carried out. */
  expect(selectProjectAccount({ ...input, bindings: [], requestedId: SPARE, requestedChoice, inactiveIds: [] }))
    .toEqual({ kind: "available", accountId: SPARE });
});
