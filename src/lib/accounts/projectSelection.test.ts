import { expect, test } from "bun:test";

import type { DurableQuotaObservation } from "./migration/contracts";
import type { AccountProjectBinding } from "./projectBindings";
import { admitAutomaticAccountTarget, placedAccountHolds, selectProjectAccount, type SelectionAccount } from "./projectSelection";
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
      expect(selectProjectAccount(input)).toEqual({ kind: "available", accountId: SPARE });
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
  expect(selectProjectAccount({ ...launch, observations, now: later })).toEqual({ kind: "available", accountId: SPARE });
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
  expect(selectProjectAccount(request)).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...request, requestedId: RESERVED })).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...request, accounts: [ACCOUNTS[0]!] })).toMatchObject({ kind: "exhausted", resetsAt: reset });
  expect(selectProjectAccount({ ...request, now: reset * 1000 })).toEqual({ kind: "available", accountId: RESERVED });
  if (window === "tier") expect(selectProjectAccount({ ...request, model: "opus" })).toEqual({ kind: "available", accountId: RESERVED });
});

test("all allowed stale Claude windows spent report the earliest reset", () => {
  const reset = Math.floor(NOW / 1000) + 3600;
  const observations = [observation(RESERVED, 100, reset + 3600), observation(SPARE, 100, reset)];
  for (const item of observations) item.observedAt = item.authCheckedAt = new Date(NOW - 600_000).toISOString();
  expect(selectProjectAccount({ project: ATLAS, engine: "claude", accounts: ACCOUNTS, observations, bindings: [], now: NOW }))
    .toEqual({ kind: "exhausted", resetsAt: reset, allowedAccountIds: [RESERVED, SPARE] });
});

test.each([1000, 600_000])("a spent Claude primary admits only its allowed fallback, observation age %i", age => {
  const reset = Math.floor(NOW / 1000) + 3600;
  const sample = observation(RESERVED, 100, reset);
  sample.observedAt = sample.authCheckedAt = new Date(NOW - age).toISOString();
  const input = { project: ATLAS, engine: "claude" as const, accounts: [...ACCOUNTS, { id: "account-outside", authPresent: true }],
    observations: [sample, observation(SPARE, 31), observation("account-outside", 0)],
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], preferredId: RESERVED, now: NOW };
  expect(selectProjectAccount(input)).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED)] })).toMatchObject({ kind: "exhausted", resetsAt: reset });
  expect(selectProjectAccount({ ...input, requestedId: RESERVED })).toEqual({ kind: "available", accountId: RESERVED });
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

test("unbound and bound unpinned work share reset ranking while a stage pin stays put", () => {
  const reset = Math.floor(NOW / 1_000) + 86_400;
  const input = { project: ATLAS, engine: "claude" as const, accounts: ACCOUNTS,
    observations: [observation(RESERVED, 10, reset + 86_400), observation(SPARE, 50, reset)],
    preferredId: RESERVED, now: NOW };
  for (const bindings of [[], [binding(RESERVED), binding(SPARE)]]) {
    for (const unbound of ["engine-default", "capacity"] as const) {
      expect(selectProjectAccount({ ...input, bindings, unbound })).toEqual({ kind: "available", accountId: SPARE });
      expect(selectProjectAccount({ ...input, bindings, unbound, requestedId: RESERVED })).toEqual({ kind: "available", accountId: RESERVED });
    }
  }
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED)] })).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED)], requestedId: SPARE })).toEqual({
    kind: "not_allowed", accountId: SPARE, allowedAccountIds: [RESERVED],
  });
});

test("a project with no binding uses capacity on both unpinned launch paths", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 100)],
    bindings: [],
    preferredId: RESERVED,
    now: NOW,
  })).toEqual({ kind: "available", accountId: SPARE });

  /* The reviewer seam: rate-limit-aware across every account, as it always was. */
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 100), observation(SPARE, 10)],
    bindings: [],
    preferredId: RESERVED,
    unbound: "capacity",
    now: NOW,
  })).toEqual({ kind: "available", accountId: SPARE });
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

test("a terminally limited account is removed while failover stays inside the project pool (#1371)", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: [...ACCOUNTS, { id: "acct-outside", authPresent: true }],
    observations: [
      observation(RESERVED, 5),
      observation(SPARE, 20),
      observation("acct-outside", 0),
    ],
    bindings: [binding(RESERVED), binding(SPARE)],
    preferredId: RESERVED,
    unavailableIds: [RESERVED],
    now: NOW,
  })).toEqual({ kind: "available", accountId: SPARE });
});

test("an unbound automatic retry excludes its limited account and remains capacity-aware (#1371)", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 5), observation(SPARE, 20)],
    bindings: [],
    preferredId: RESERVED,
    unavailableIds: [RESERVED],
    now: NOW,
  })).toEqual({ kind: "available", accountId: SPARE });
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

  /* The same inputs with the binding removed DO switch, which is what makes the
     line above a fence rather than an accident of the fixture. */
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 100, resetsAt), observation(SPARE, 0)],
    bindings: [],
    preferredId: RESERVED,
    unbound: "capacity",
    now: NOW,
  })).toEqual({ kind: "available", accountId: SPARE });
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

test("switching inside the allowed set stays automatic", () => {
  const resetsAt = Math.floor(NOW / 1_000) + 900;
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "claude",
    accounts: ACCOUNTS,
    observations: [observation(RESERVED, 100, resetsAt), observation(SPARE, 20)],
    bindings: [binding(RESERVED), binding(SPARE)],
    preferredId: RESERVED,
    now: NOW,
  })).toEqual({ kind: "available", accountId: SPARE });
});

test("a binding on one engine leaves the other engine's selection alone", () => {
  expect(selectProjectAccount({
    project: ATLAS,
    engine: "codex",
    accounts: ACCOUNTS,
    observations: [],
    bindings: [binding(RESERVED)],
    preferredId: SPARE,
    now: NOW,
  })).toEqual({ kind: "available", accountId: SPARE });
});


test("project capacity and headless selection use the requested model's bucket", () => {
  const sample = observation(RESERVED, 10);
  sample.limits!.weekly = { usedPercent: 20, resetsAt: NOW / 1000 + 3600 };
  sample.limits!.tiers = [
    { tier: "fable", usedPercent: 10, resetsAt: NOW / 1000 + 3600 },
    { tier: "opus", usedPercent: 100, resetsAt: NOW / 1000 + 7200 },
  ];
  for (const bindings of [[], [binding(RESERVED)]]) {
    const select = (model: string) => selectProjectAccount({ project: ATLAS, engine: "claude", accounts: [ACCOUNTS[0]],
      observations: [sample], bindings, unbound: "capacity", model, now: NOW });
    for (const model of ["fable", "sonnet", "haiku", "unknown-model"]) {
      expect(select(model)).toEqual({ kind: "available", accountId: RESERVED });
    }
    expect(select("opus").kind).toBe("exhausted");
    sample.limits!.tiers![0].usedPercent = 100;
    sample.limits!.tiers![1].usedPercent = 10;
    expect(select("fable").kind).toBe("exhausted");
    expect(select("opus").kind).toBe("available");
    sample.limits!.tiers![0].usedPercent = 10;
    sample.limits!.tiers![1].usedPercent = 100;
  }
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
  expect(selectProjectAccount({ ...request, requireCapacity: false })).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...request, observations: [{ ...observation(RESERVED, 25), engine }] }))
    .toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...request, unavailableIds: [RESERVED] }).kind).toBe("unavailable");
  expect(selectProjectAccount({ ...request, bindings: [{ ...binding(SPARE), engine }] }).kind).toBe("not_allowed");
});

test("fallback binding waits for all primaries and yields when capacity returns", () => {
  const reset = Math.floor(NOW / 1_000) + 3600;
  const input = { project: ATLAS, engine: "claude" as const, accounts: ACCOUNTS,
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], now: NOW };
  expect(selectProjectAccount({ ...input, observations: [observation(RESERVED, 32, reset + 3600), observation(SPARE, 70, reset)] }))
    .toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...input, observations: [observation(RESERVED, 100, reset), observation(SPARE, 70, reset)] }))
    .toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...input, observations: [observation(RESERVED, 0, reset + 3600), observation(SPARE, 70, reset)] }))
    .toEqual({ kind: "available", accountId: RESERVED });
  for (const requestedChoice of ["explicit", "fenced"] as const) {
    expect(selectProjectAccount({ ...input, observations: [observation(RESERVED, 0)], requestedId: SPARE, requestedChoice }))
      .toEqual({ kind: "available", accountId: SPARE });
  }
});

test.each([
  ["claude", "weekly", 100], ["claude", "session", 101],
  ["codex", "weekly", 101], ["codex", "session", 100],
] as const)("%s automatic selection skips a primary at %s exhaustion (%i%%)", (engine, window, usedPercent) => {
  const reset = NOW / 1000 + 3600;
  const primary = { ...observation(RESERVED, 30, reset), engine };
  primary.limits!.weekly = { usedPercent: 30, resetsAt: reset };
  primary.limits![window] = { usedPercent, resetsAt: reset, observedAt: NOW / 1000 - 1 };
  const companion = window === "session" ? "weekly" : "session";
  primary.limits![companion]!.observedAt = NOW / 1000 - 600;
  const fallback = { ...observation(SPARE, 60), engine };
  fallback.limits!.weekly = { usedPercent: 65, resetsAt: reset };
  const spareReset = reset - 1200;
  const exhaustedFallback = { ...fallback, limits: { ...fallback.limits!, weekly: { usedPercent: 100, resetsAt: spareReset } } };
  const input = { project: ATLAS, engine, accounts: [...ACCOUNTS, { id: "account-outside", authPresent: true }],
    bindings: [{ ...binding(RESERVED), engine }, { ...binding(SPARE), engine, fallback: true }], now: NOW };
  expect(selectProjectAccount({ ...input, observations: [primary, fallback] })).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...input, observations: [primary, exhaustedFallback] }))
    .toEqual({ kind: "exhausted", allowedAccountIds: [RESERVED, SPARE], resetsAt: spareReset });
  for (const ranking of ["seat-recovery", "seat"] as const) {
    expect(selectProjectAccount({ ...input, ranking, observations: [primary, fallback] }))
      .toEqual({ kind: "exhausted", allowedAccountIds: [RESERVED], resetsAt: reset });
    expect(selectProjectAccount({ ...input, ranking, observations: [primary, fallback], requestedId: RESERVED, requireCapacity: true }))
      .toEqual({ kind: "exhausted", allowedAccountIds: [RESERVED], resetsAt: reset });
  }
});

test.each(["claude", "codex"] as const)("%s unknown quota yields to fresh fallback headroom", engine => {
  const reset = NOW / 1000 + 3600;
  const primary = { ...observation(RESERVED, 100, reset), engine };
  primary.limits!.weekly = { usedPercent: 10, resetsAt: reset };
  primary.limits!.session!.observedAt = NOW / 1000 - 600;
  const fallback = { ...observation(SPARE, 60), engine };
  fallback.limits!.weekly = { usedPercent: 50, resetsAt: reset };
  const input = { project: ATLAS, engine, accounts: ACCOUNTS,
    bindings: [{ ...binding(RESERVED), engine }, { ...binding(SPARE), engine, fallback: true }], now: NOW };
  expect(selectProjectAccount({ ...input, observations: [primary, fallback] })).toEqual({ kind: "available", accountId: SPARE });
  for (const ranking of [undefined, "seat-recovery", "seat"] as const) {
    if (ranking) expect(selectProjectAccount({ ...input, ranking, observations: [primary, fallback] }))
      .toEqual(selectProjectAccount({ ...input, ranking, accounts: [ACCOUNTS[0]!], observations: [primary] }));
    const singleton = selectProjectAccount({ ...input, ranking, unavailableIds: [SPARE], observations: [primary] });
    expect(singleton.kind).toBe(engine === "claude" ? "exhausted" : ranking === "seat" ? "unavailable" : "available");
  }
});

test.each(["claude", "codex"] as const)("%s seat recovery accepts a 97% eligible alternate over an exhausted or stale primary", engine => {
  const reset = NOW / 1000 + 3600;
  const primary = { ...observation(RESERVED, 100, reset), engine };
  primary.limits!.weekly = { usedPercent: 100, resetsAt: reset };
  const fallback = { ...observation(SPARE, 97, reset), engine };
  fallback.limits!.weekly = { usedPercent: 97, resetsAt: reset };
  const bindings = [{ ...binding(RESERVED), engine }, { ...binding(SPARE), engine }];
  const input = { project: ATLAS, engine, accounts: ACCOUNTS, bindings, now: NOW, ranking: "seat-recovery" as const };
  expect(selectProjectAccount({ ...input, observations: [primary, fallback] })).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...input, ranking: "seat", observations: [primary, fallback] }))
    .toMatchObject({ kind: "unavailable", allowedAccountIds: [RESERVED, SPARE] });

  const stalePrimary = { ...primary, observedAt: new Date(NOW - 10 * 60_000).toISOString(), authCheckedAt: new Date(NOW - 10 * 60_000).toISOString() };
  expect(selectProjectAccount({ ...input, observations: [stalePrimary, fallback] })).toEqual({ kind: "available", accountId: SPARE });
});

test.each(["seat-recovery", "seat"] as const)("%s excludes disabled, fallback-only and excluded accounts before ranking or replay", ranking => {
  const ids = [RESERVED, SPARE, "excluded", "disabled", "outside"];
  const input = {
    project: ATLAS, engine: "claude" as const, now: NOW, ranking,
    accounts: ids.map(id => ({ id, authPresent: true })),
    observations: ids.map(id => {
      const sample = observation(id, id === RESERVED ? 70 : 1, NOW / 1000 + 3600);
      sample.limits!.weekly = sample.limits!.session;
      return sample;
    }),
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }, binding("excluded"), binding("disabled")],
    preferredId: SPARE, inactiveIds: ["disabled"], excludedIds: ["excluded"],
  };
  expect(selectProjectAccount(input)).toEqual({ kind: "available", accountId: RESERVED });
  for (const requestedId of ids.slice(1)) {
    expect(selectProjectAccount({ ...input, requestedId, requestedChoice: "explicit", requireCapacity: true }).kind)
      .toBe(requestedId === "disabled" ? "inactive" : "not_allowed");
  }
  expect(selectProjectAccount({ ...input, inactiveIds: ["disabled", RESERVED] }))
    .toEqual({ kind: "unavailable", allowedAccountIds: [] });
  expect(selectProjectAccount({ ...input, bindings: [], accounts: [ACCOUNTS[1]!], excludedIds: [SPARE] }))
    .toEqual({ kind: "unavailable", allowedAccountIds: [] });
});

test("only a rotation pinned to its incumbent can retain a fallback binding", () => {
  const input = {
    project: ATLAS, engine: "claude" as const, now: NOW, ranking: "seat-recovery" as const,
    accounts: ACCOUNTS, observations: ACCOUNTS.map(({ id }) => observation(id, 10, NOW / 1000 + 3600)),
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }],
    incumbentId: SPARE, requestedId: SPARE, requireCapacity: true, inactiveIds: [] as string[],
  };
  expect(selectProjectAccount(input)).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...input, requestedId: null })).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...input, incumbentId: RESERVED }).kind).toBe("not_allowed");
  expect(selectProjectAccount({ ...input, ranking: "seat" }).kind).toBe("not_allowed");
  expect(selectProjectAccount({ ...input, inactiveIds: [SPARE] }).kind).toBe("inactive");
  expect(selectProjectAccount({ ...input, excludedIds: [SPARE] }).kind).toBe("not_allowed");
  expect(selectProjectAccount({ ...input, bindings: [binding(RESERVED)] })).toEqual({
    kind: "not_allowed", accountId: SPARE, allowedAccountIds: [RESERVED],
  });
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

test("fallback priority covers every primary and remains scoped to engine and project", () => {
  const third = "acct-third";
  const reset = Math.floor(NOW / 1_000) + 3600;
  const input = { project: ATLAS, engine: "claude" as const,
    accounts: [...ACCOUNTS, { id: third, authPresent: true }],
    bindings: [binding(RESERVED), binding(third), { ...binding(SPARE), fallback: true }], now: NOW };
  const observations = [observation(RESERVED, 100, reset), observation(third, 32, reset + 3600), observation(SPARE, 70, reset)];
  expect(selectProjectAccount({ ...input, observations })).toEqual({ kind: "available", accountId: third });
  expect(selectProjectAccount({ ...input, observations, unavailableIds: [third] })).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...input, observations, bindings: [binding(RESERVED), binding(third), binding(SPARE),
    { ...binding(SPARE, "project-other"), fallback: true }] })).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount({ ...input, engine: "codex", observations: observations.map(row => ({ ...row, engine: "codex" })) })).toEqual({ kind: "available", accountId: SPARE });
});

test("automatic migration to fallback waits for primary capacity to be exhausted", () => {
  const input = { project: ATLAS, engine: "claude" as const, targetId: SPARE,
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], now: NOW };
  expect(admitAutomaticAccountTarget({ ...input, observations: [observation(RESERVED, 32), observation(SPARE, 70)] }).kind).toBe("unavailable");
  expect(admitAutomaticAccountTarget({ ...input, observations: [observation(RESERVED, 100), observation(SPARE, 70)] })).toEqual({ kind: "available", accountId: SPARE });
});

test("automatic migration to fallback does not wait for a primary whose sign-in cannot work", () => {
  const input = { project: ATLAS, engine: "claude" as const, targetId: SPARE, observations: [observation(RESERVED, 32), observation(SPARE, 70)],
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], now: NOW };
  const admit = (primary: Partial<SelectionAccount>) => admitAutomaticAccountTarget({ ...input,
    accounts: [{ id: RESERVED, authPresent: true, ...primary }, { id: SPARE, authPresent: true }] }).kind;
  expect(admit({})).toBe("unavailable");
  expect(admit({ credentialGap: "no_subscription" })).toBe("available");
  expect(admit({ credentialGap: "signed_out" })).toBe("available");
  expect(admit({ authPresent: false })).toBe("available");
});

test.each(["bound", "unbound"] as const)("an automatic move to a target of a %s project whose sign-in is known to be missing is refused, and the operator's switch is not", pool => {
  const admit = (target: Partial<SelectionAccount>, over: { operatorSwitch?: boolean } = {}) => admitAutomaticAccountTarget({ project: ATLAS, engine: "claude",
    targetId: SPARE, accounts: [{ id: SPARE, authPresent: true, ...target }], observations: [], now: NOW, ...over,
    bindings: pool === "bound" ? [binding(RESERVED), binding(SPARE)] : [] });
  const refused = { kind: "unavailable" as const, allowedAccountIds: pool === "bound" ? [RESERVED, SPARE] : [SPARE], signInAgain: [SPARE] };
  const taken = { kind: "available" as const, accountId: SPARE };
  for (const missing of [{ credentialGap: "no_subscription" }, { credentialGap: "signed_out" }, { authPresent: false, credentialState: "absent" }] as const) {
    expect(admit(missing)).toEqual(refused);
    expect(admit(missing, { operatorSwitch: true })).toEqual(taken);
  }
  for (const state of ["present", "unknown", "unsafe"] as const) expect(admit({ credentialState: state })).toEqual(taken);
});

test("a refusal names the permitted sign-ins that are gone or lack a token or a plan, and only those", () => {
  const third = "carrier-third";
  const unread = "carrier-unread";
  const select = (inactiveIds: string[], bindings: ReturnType<typeof binding>[] = []) => selectProjectAccount({ project: ATLAS, engine: "claude",
    accounts: [{ id: RESERVED, authPresent: true, credentialGap: "no_subscription" }, { id: SPARE, authPresent: true, credentialGap: "signed_out" },
      { id: third, authPresent: false, credentialState: "absent" }, { id: unread, authPresent: false, credentialState: "unknown" }],
    observations: [], bindings, now: NOW, inactiveIds });
  expect(select([])).toEqual({ kind: "unavailable", allowedAccountIds: [RESERVED, SPARE, third, unread], signInAgain: [RESERVED, SPARE, third] });
  expect(select([SPARE])).toEqual({ kind: "unavailable", allowedAccountIds: [RESERVED, third, unread], signInAgain: [RESERVED, third] });
  expect(select([], [binding(SPARE)])).toEqual({ kind: "unavailable", allowedAccountIds: [SPARE], signInAgain: [SPARE] });
  expect(select([], [binding(third)])).toEqual({ kind: "unavailable", allowedAccountIds: [third], signInAgain: [third] });
  /* An unread sign-in is not known to lack anything. */
  expect(select([], [binding(unread)])).toEqual({ kind: "unavailable", allowedAccountIds: [unread] });
});

test.each(["bound", "unbound"] as const)("a %s pool whose other account is at its limit names the sign-in to repair and keeps the reset", pool => {
  const reset = Math.floor(NOW / 1_000) + 3_600;
  const select = (lacking: Partial<SelectionAccount>, over: Partial<Parameters<typeof selectProjectAccount>[0]> = {}) => selectProjectAccount({
    project: ATLAS, engine: "claude", accounts: [{ id: RESERVED, authPresent: true, ...lacking }, { id: SPARE, authPresent: true }],
    observations: [observation(SPARE, 100, reset)], bindings: pool === "bound" ? [binding(RESERVED), binding(SPARE)] : [], inactiveIds: [], now: NOW, ...over });
  const full = { kind: "exhausted" as const, resetsAt: reset, allowedAccountIds: [RESERVED, SPARE] };
  for (const missing of [{ credentialGap: "no_subscription" }, { credentialGap: "signed_out" }, { authPresent: false, credentialState: "absent" }] as const) {
    expect(select(missing)).toEqual({ ...full, signInAgain: [RESERVED] });
    /* Work held to the full account waits for that one, whatever the other lacks. */
    expect(select(missing, { requestedId: SPARE, requireCapacity: true })).toEqual({ ...full, allowedAccountIds: [SPARE] });
    expect(select(missing, { inactiveIds: [RESERVED] })).toEqual({ ...full, allowedAccountIds: [SPARE] });
  }
  for (const credentialState of ["unknown", "unsafe"] as const) expect(select({ authPresent: false, credentialState })).toEqual(full);
  expect(select({}, { observations: [observation(RESERVED, 100, reset + 60), observation(SPARE, 100, reset)] })).toEqual(full);
});

test("fallback placement keeps ongoing work while new launches return to a primary", () => {
  const input = { project: ATLAS, engine: "claude" as const,
    observations: [observation(RESERVED, 0), observation(SPARE, 70)],
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], now: NOW };
  expect(placedAccountHolds({ ...input, accountId: SPARE })).toBe(true);
  expect(selectProjectAccount({ ...input, accounts: ACCOUNTS })).toEqual({ kind: "available", accountId: RESERVED });
});

test("fallback covers blocked, limit-wait and credit-guarded primaries", () => {
  const input = { project: ATLAS, engine: "claude" as const, accounts: ACCOUNTS,
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], now: NOW };
  for (const primary of [{ ...observation(RESERVED, 32), authenticated: false },
    { ...observation(RESERVED, 32), limitReached: true }]) {
    expect(selectProjectAccount({ ...input, observations: [primary, observation(SPARE, 70)] })).toEqual({ kind: "available", accountId: SPARE });
  }
  const guarded = observation(RESERVED, 99);
  guarded.limits!.credits = { hasCredits: true, balance: "10", unlimited: false };
  expect(selectProjectAccount({ ...input, engine: "codex",
    bindings: input.bindings.map(row => ({ ...row, engine: "codex" })),
    observations: [guarded, observation(SPARE, 70)].map(row => ({ ...row, engine: "codex" })) }))
    .toEqual({ kind: "available", accountId: SPARE });
});

/* Accounts the operator hid («Сховати»): never chosen for new work, whoever asks. */
test.each(["claude", "codex"] as const)("a hidden %s account is never the primary, the fallback or the next choice", engine => {
  const reset = Math.floor(NOW / 1_000) + 3600;
  const observations = [{ ...observation(RESERVED, 5, reset), engine }, { ...observation(SPARE, 90, reset), engine }];
  const base = { project: ATLAS, engine, accounts: ACCOUNTS, observations, now: NOW };
  /* Unbound: the roomier account wins until it is hidden. */
  expect(selectProjectAccount({ ...base, bindings: [], inactiveIds: [] })).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount({ ...base, bindings: [], inactiveIds: [RESERVED], preferredId: RESERVED }))
    .toEqual({ kind: "available", accountId: SPARE });
  /* Bound: a hidden primary hands work to the fallback; a hidden fallback is never reached. */
  const bindings = [{ ...binding(RESERVED), engine }, { ...binding(SPARE), engine, fallback: true }];
  expect(selectProjectAccount({ ...base, bindings, inactiveIds: [RESERVED] })).toEqual({ kind: "available", accountId: SPARE });
  const spentPrimary = [{ ...observation(RESERVED, 100, reset), engine }, observations[1]!];
  expect(selectProjectAccount({ ...base, observations: spentPrimary, bindings, inactiveIds: [SPARE] }))
    .toEqual({ kind: "exhausted", resetsAt: reset, allowedAccountIds: [RESERVED] });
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

test("an automatic move onto a hidden account parks the work; placed work on it does not hold", () => {
  const observations = [observation(RESERVED, 5), observation(SPARE, 5)];
  const bindings = [binding(RESERVED), binding(SPARE)];
  expect(admitAutomaticAccountTarget({ project: ATLAS, engine: "claude", targetId: SPARE, observations, bindings, now: NOW, inactiveIds: [SPARE] }))
    .toEqual({ kind: "inactive", accountId: SPARE, allowedAccountIds: [RESERVED, SPARE] });
  expect(admitAutomaticAccountTarget({ project: null, engine: "claude", targetId: SPARE, observations, bindings: [], now: NOW, inactiveIds: [SPARE] }).kind)
    .toBe("inactive");
  expect(placedAccountHolds({ project: ATLAS, engine: "claude", accountId: SPARE, observations, now: NOW, inactiveIds: [SPARE] })).toBe(false);
  expect(placedAccountHolds({ project: ATLAS, engine: "claude", accountId: SPARE, observations, now: NOW, inactiveIds: [] })).toBe(true);
});

test("placed work holds its account whatever the project's list names; only Claude stays without room", () => {
  const reset = Math.floor(NOW / 1_000) + 3600;
  for (const engine of ["claude", "codex"] as const) {
    const holds = (row: ReturnType<typeof observation> | null, inactiveIds: string[] = []) => placedAccountHolds({
      project: ATLAS, engine, accountId: SPARE, observations: row ? [{ ...row, engine }] : [], now: NOW, inactiveIds });
    const keepsWithoutRoom = engine === "claude";
    expect(holds(observation(SPARE, 40, reset))).toBe(true);
    expect(holds(null)).toBe(true);
    expect(holds(observation(SPARE, 100, reset))).toBe(keepsWithoutRoom);
    expect(holds({ ...observation(SPARE, 40, reset), authenticated: false })).toBe(keepsWithoutRoom);
    expect(holds(observation(SPARE, 40, reset), [SPARE])).toBe(false);
  }
});
