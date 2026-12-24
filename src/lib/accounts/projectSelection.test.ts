import { expect, test } from "bun:test";

import type { DurableQuotaObservation } from "./migration/contracts";
import type { AccountProjectBinding } from "./projectBindings";
import { admitAutomaticAccountTarget, placedAccountHolds, selectProjectAccount } from "./projectSelection";
import { accountQuotaVerdict, selectHeadlessAccount } from "./headlessSelection";
import { accountReserveStatuses, type ReserveStatus } from "./accountReserve";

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
      // A weekly or tier reading at 99 is over the default 95 % ceiling; the
      // lone account is still taken, as the least used, and says so.
      expect(selectProjectAccount({ ...input, accounts: [ACCOUNTS[0]!] })).toEqual(usedPercent === 100
        ? { kind: "exhausted", resetsAt: reset, allowedAccountIds: [RESERVED] }
        : { kind: "available", accountId: RESERVED, ...(window === "session" ? {} : { ceilingsIgnored: true }) });
      expect(selectProjectAccount(input)).toEqual({ kind: "available", accountId: SPARE });
      expect(accountQuotaVerdict(observations, SPARE, NOW, input.model).capacity).toBe("available");
    }
  }
});

test("a Claude stage selected at 99 percent is guarded only after a newer reading crosses 100 percent", () => {
  const reset = Math.floor(NOW / 1000) + 3600;
  const launchSample = observation(RESERVED, 0, reset);
  launchSample.limits!.weekly = { usedPercent: 99, resetsAt: reset };
  // «Без стелі» on both accounts, so the 99 percent launch is the capacity rule alone.
  const noCeiling = ACCOUNTS.map(account => ({ engine: "claude" as const, accountId: account.id, project: ATLAS, createdAt: new Date(NOW - 60_000).toISOString(), ceiling: 100 }));
  const launch = { project: ATLAS, engine: "claude" as const, model: "fable", accounts: ACCOUNTS,
    observations: [launchSample], bindings: noCeiling, preferredId: RESERVED, now: NOW };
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

test("fallback placement keeps ongoing work while new launches return to a primary", () => {
  const input = { project: ATLAS, engine: "claude" as const,
    observations: [observation(RESERVED, 0), observation(SPARE, 70)],
    bindings: [binding(RESERVED), { ...binding(SPARE), fallback: true }], now: NOW };
  expect(placedAccountHolds({ ...input, accountId: SPARE })).toBe(true);
  expect(selectProjectAccount({ ...input, accounts: ACCOUNTS })).toEqual({ kind: "available", accountId: RESERVED });
});

test("a Claude placement holds without room until the binding drops it; Codex still moves on lost room", () => {
  const input = { project: ATLAS, observations: [observation(RESERVED, 100), observation(SPARE, 0)],
    bindings: [binding(RESERVED), binding(SPARE)], now: NOW };
  expect(placedAccountHolds({ ...input, engine: "claude", accountId: RESERVED })).toBe(true);
  expect(placedAccountHolds({ ...input, engine: "claude", accountId: RESERVED, bindings: [binding(SPARE)] })).toBe(false);
  expect(placedAccountHolds({ ...input, engine: "codex", accountId: RESERVED,
    bindings: input.bindings.map(row => ({ ...row, engine: "codex" })),
    observations: input.observations.map(row => ({ ...row, engine: "codex" })) })).toBe(false);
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
  expect(placedAccountHolds({ project: ATLAS, engine: "claude", accountId: SPARE, observations, bindings, now: NOW, inactiveIds: [SPARE] })).toBe(false);
  expect(placedAccountHolds({ project: ATLAS, engine: "claude", accountId: SPARE, observations, bindings, now: NOW, inactiveIds: [] })).toBe(true);
});

test("placed work holds its account by the same rule with a binding and without one; only Claude stays without room", () => {
  const reset = Math.floor(NOW / 1_000) + 3600;
  for (const engine of ["claude", "codex"] as const) {
    for (const bindings of [[], [binding(RESERVED), binding(SPARE)].map((row) => ({ ...row, engine }))]) {
      const holds = (row: ReturnType<typeof observation> | null, inactiveIds: string[] = []) => placedAccountHolds({
        project: ATLAS, engine, accountId: SPARE, observations: row ? [{ ...row, engine }] : [], bindings, now: NOW, inactiveIds });
      const keepsWithoutRoom = engine === "claude";
      expect(holds(observation(SPARE, 40, reset))).toBe(true);
      expect(holds(null)).toBe(true);
      expect(holds(observation(SPARE, 100, reset))).toBe(keepsWithoutRoom);
      expect(holds({ ...observation(SPARE, 40, reset), authenticated: false })).toBe(keepsWithoutRoom);
      expect(holds(observation(SPARE, 40, reset), [SPARE])).toBe(false);
    }
    /* A pool that dropped the account no longer holds the work there. */
    expect(placedAccountHolds({ project: ATLAS, engine, accountId: SPARE, observations: [], bindings: [{ ...binding(RESERVED), engine }], now: NOW, inactiveIds: [] })).toBe(false);
  }
});

/* ── Weekly usage ceilings (default 95 %, least-used fallback) ───────────── */

const CEILING_RESET = Math.floor(NOW / 1_000) + 86_400;
const DAY_MS = 86_400_000;

function codexWeekly(accountId: string, used: number, options: { ageMs?: number; reset?: number | null } = {}): DurableQuotaObservation {
  const at = new Date(NOW - (options.ageMs ?? 1_000)).toISOString();
  return {
    engine: "codex", accountId, authenticated: true, authCheckedAt: at, observedAt: at,
    limits: { session: null, weekly: { usedPercent: used, resetsAt: options.reset === undefined ? CEILING_RESET : options.reset }, plan: "pro", capturedAt: Math.floor((NOW - (options.ageMs ?? 1_000)) / 1_000) },
    provenance: { source: "live", reason: null, staleSince: null }, bootId: "boot-ceiling-selection",
  };
}

function codexRow(accountId: string, extra: Partial<AccountProjectBinding> = {}, project = ATLAS): AccountProjectBinding {
  return { engine: "codex", accountId, project, createdAt: new Date(NOW - 60_000).toISOString(), ...extra };
}

const codexInput = (observations: DurableQuotaObservation[], bindings: AccountProjectBinding[], extra: Record<string, unknown> = {}) => ({
  project: ATLAS, engine: "codex" as const, accounts: ACCOUNTS, observations, bindings, preferredId: RESERVED, now: NOW, ...extra,
});

test("the live stale case: the account at a stale 100 percent is skipped and the 52 percent one is picked", () => {
  const observations = [codexWeekly(RESERVED, 100, { ageMs: 6 * 60_000 }), codexWeekly(SPARE, 52, { ageMs: 6 * 60_000 })];
  expect(selectProjectAccount(codexInput(observations, []))).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount(codexInput(observations, [codexRow(RESERVED), codexRow(SPARE)]))).toEqual({ kind: "available", accountId: SPARE });
});

test("an account with no ceiling is skipped at the 95 percent default, with or without a project", () => {
  const observations = [codexWeekly(RESERVED, 96), codexWeekly(SPARE, 70)];
  expect(selectProjectAccount(codexInput(observations, []))).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount(codexInput(observations, [], { project: null }))).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 94), codexWeekly(SPARE, 94)], []))).toEqual({ kind: "available", accountId: RESERVED });
});

test("a ceiling is per project: the same account at 60 percent is skipped only where its ceiling is 50", () => {
  const observations = [codexWeekly(RESERVED, 60), codexWeekly(SPARE, 70)];
  const bindings = [codexRow(RESERVED, { ceiling: 50 }), codexRow(SPARE), codexRow(RESERVED, {}, "project-beacon"), codexRow(SPARE, {}, "project-beacon")];
  expect(selectProjectAccount(codexInput(observations, bindings))).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount(codexInput(observations, bindings, { project: "project-beacon" }))).toEqual({ kind: "available", accountId: RESERVED });
});

test("«Без стелі» (100) never skips an account that still has room", () => {
  const observations = [codexWeekly(RESERVED, 99), codexWeekly(SPARE, 98)];
  expect(selectProjectAccount(codexInput(observations, [codexRow(RESERVED, { ceiling: 100 }), codexRow(SPARE)]))).toEqual({ kind: "available", accountId: RESERVED });
});

test("a stale reading at the ceiling counts as over until its reset", () => {
  const stale = codexWeekly(RESERVED, 96, { ageMs: 2 * DAY_MS });
  const fresh = codexWeekly(SPARE, 40);
  expect(selectProjectAccount(codexInput([stale, fresh], []))).toEqual({ kind: "available", accountId: SPARE });
  // The reset has passed: the old number no longer holds the account back, and it keeps the routing preference.
  const passed = codexWeekly(RESERVED, 96, { ageMs: 2 * DAY_MS, reset: Math.floor(NOW / 1_000) - 60 });
  expect(selectProjectAccount(codexInput([passed], [])).kind).toBe("available");
});

test("a reserve account serves only after every primary is over its ceiling, then the least used of all is taken", () => {
  const rows = [codexRow(RESERVED), codexRow(SPARE, { fallback: true })];
  // Primary under its ceiling wins over a roomier reserve.
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 80), codexWeekly(SPARE, 10)], rows))).toEqual({ kind: "available", accountId: RESERVED });
  // Primary over its ceiling, reserve under: the reserve.
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 96), codexWeekly(SPARE, 10)], rows))).toEqual({ kind: "available", accountId: SPARE });
  // Both over: ceilings are ignored and the least used one, reserve or not, takes the work.
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 96)], rows)))
    .toEqual({ kind: "available", accountId: SPARE, ceilingsIgnored: true });
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 96), codexWeekly(SPARE, 97)], rows)))
    .toEqual({ kind: "available", accountId: RESERVED, ceilingsIgnored: true });
});

test("when every account is over, an exhausted one is never taken and a lone exhausted pool still answers exhausted", () => {
  const rows = [codexRow(RESERVED), codexRow(SPARE)];
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 100), codexWeekly(SPARE, 97)], rows)))
    .toEqual({ kind: "available", accountId: SPARE, ceilingsIgnored: true });
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 100), codexWeekly(SPARE, 100)], rows)))
    .toMatchObject({ kind: "exhausted", resetsAt: CEILING_RESET });
});

test("a named account and the placement of running work ignore ceilings", () => {
  const observations = [codexWeekly(RESERVED, 97), codexWeekly(SPARE, 10)];
  const rows = [codexRow(RESERVED), codexRow(SPARE)];
  expect(selectProjectAccount(codexInput(observations, rows, { requestedId: RESERVED }))).toEqual({ kind: "available", accountId: RESERVED });
  expect(placedAccountHolds({ ...codexInput(observations, rows), accountId: RESERVED })).toBe(true);
});

test("a recovery target over its ceiling gives way only while another account is under", () => {
  const rows = [codexRow(RESERVED), codexRow(SPARE)];
  const target = { requestedId: RESERVED, requireCapacity: true };
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 10)], rows, target)).kind).toBe("unavailable");
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 98)], rows, target)))
    .toEqual({ kind: "available", accountId: RESERVED, ceilingsIgnored: true });
});

test("Claude work returning to its own account is never held for a ceiling another account is under", () => {
  const observations = [codexWeekly(RESERVED, 97), codexWeekly(SPARE, 10)].map(row => ({ ...row, engine: "claude" as const }));
  const bindings = [{ ...codexRow(RESERVED), engine: "claude" as const }, { ...codexRow(SPARE), engine: "claude" as const }];
  expect(selectProjectAccount({ project: ATLAS, engine: "claude", accounts: ACCOUNTS, observations, bindings, now: NOW,
    requestedId: RESERVED, requireCapacity: true })).toEqual({ kind: "available", accountId: RESERVED, ceilingsIgnored: true });
  // New unpinned work still prefers the account under its ceiling.
  expect(selectProjectAccount({ project: ATLAS, engine: "claude", accounts: ACCOUNTS, observations, bindings, now: NOW }))
    .toEqual({ kind: "available", accountId: SPARE });
});

test("an automatic move onto an over-ceiling target parks only while another allowed account is under its ceiling", () => {
  const rows = [codexRow(RESERVED), codexRow(SPARE)];
  const admit = (observations: DurableQuotaObservation[], bindings = rows, project: string | null = ATLAS) =>
    admitAutomaticAccountTarget({ project, engine: "codex", targetId: RESERVED, observations, bindings, now: NOW });
  expect(admit([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 10)]).kind).toBe("unavailable");
  expect(admit([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 98)])).toEqual({ kind: "available", accountId: RESERVED });
  expect(admit([codexWeekly(RESERVED, 94), codexWeekly(SPARE, 10)])).toEqual({ kind: "available", accountId: RESERVED });
  // The other account is spent, so it is no alternative.
  expect(admit([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 100)])).toEqual({ kind: "available", accountId: RESERVED });
  // An unbound project keeps its historical admission.
  expect(admit([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 10)], [], "project-unbound")).toEqual({ kind: "available", accountId: RESERVED });
});

test("the credit guard still holds when ceilings are ignored", () => {
  const guarded = codexWeekly(RESERVED, 99);
  guarded.limits!.credits = { hasCredits: true, balance: "10", unlimited: false };
  const rows = [codexRow(RESERVED), codexRow(SPARE)];
  expect(selectProjectAccount(codexInput([guarded, codexWeekly(SPARE, 97)], rows)))
    .toEqual({ kind: "available", accountId: SPARE, ceilingsIgnored: true });
  expect(selectProjectAccount(codexInput([guarded], [codexRow(RESERVED)]))).toMatchObject({ kind: "exhausted" });
});

/* ── The operator's account reserve: a fence on every automatic path ────── */

function reserveStatus(accountId: string, blocks: boolean, until: number | null = CEILING_RESET - 3_600): ReserveStatus {
  return {
    engine: "codex", accountId, shape: "ceiling", percent: 85, daytime: null, active: true, usedPercent: blocks ? 88 : 40,
    resetsAt: CEILING_RESET, pacePerDay: null, todaySpend: null, blocks, until: blocks ? until : null,
    reason: blocks ? `codex account ${accountId} is at 88% of its weekly window, past the operator's reserve that stops new work at 85%` : null,
  };
}
const held = (...statuses: ReserveStatus[]) => new Map(statuses.map(status => [status.accountId, status] as const));

test("unpinned work skips an account past its reserve and takes another allowed account", () => {
  const observations = [codexWeekly(RESERVED, 40), codexWeekly(SPARE, 60)];
  const reserves = held(reserveStatus(RESERVED, true));
  expect(selectProjectAccount(codexInput(observations, [], { reserves }))).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount(codexInput(observations, [codexRow(RESERVED), codexRow(SPARE)], { reserves }))).toEqual({ kind: "available", accountId: SPARE });
  // A reserve that does not block changes nothing.
  expect(selectProjectAccount(codexInput(observations, [], { reserves: held(reserveStatus(RESERVED, false)) }))).toEqual({ kind: "available", accountId: RESERVED });
});

test("when every allowed account is past its reserve, the work parks with the reserve's reason and the earliest lift", () => {
  const observations = [codexWeekly(RESERVED, 40), codexWeekly(SPARE, 60)];
  const reserves = held(reserveStatus(RESERVED, true, CEILING_RESET - 7_200), reserveStatus(SPARE, true, CEILING_RESET - 3_600));
  const refused = selectProjectAccount(codexInput(observations, [codexRow(RESERVED), codexRow(SPARE)], { reserves }));
  expect(refused).toMatchObject({ kind: "exhausted", resetsAt: CEILING_RESET - 7_200, allowedAccountIds: [RESERVED, SPARE] });
  expect(refused.kind === "exhausted" && refused.reserve?.accountIds).toEqual([RESERVED, SPARE]);
  expect(refused.kind === "exhausted" && refused.reserve?.reason).toContain("operator's reserve");
  // The reserve is never bypassed by the least-used step that soft ceilings fall back to.
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 97), codexWeekly(SPARE, 96)], [], { reserves: held(reserveStatus(SPARE, true)) })))
    .toEqual({ kind: "available", accountId: RESERVED, ceilingsIgnored: true });
  expect(selectProjectAccount(codexInput([codexWeekly(RESERVED, 100), codexWeekly(SPARE, 96)], [], { reserves: held(reserveStatus(SPARE, true)) })))
    .toMatchObject({ kind: "exhausted", reserve: { accountIds: [SPARE] } });
});

test("a primary past its reserve hands unpinned work to the fallback binding", () => {
  const rows = [codexRow(RESERVED), codexRow(SPARE, { fallback: true })];
  const observations = [codexWeekly(RESERVED, 50), codexWeekly(SPARE, 10)];
  expect(selectProjectAccount(codexInput(observations, rows))).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount(codexInput(observations, rows, { reserves: held(reserveStatus(RESERVED, true)) }))).toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount(codexInput(observations, rows, { reserves: held(reserveStatus(SPARE, true), reserveStatus(RESERVED, true)) })))
    .toMatchObject({ kind: "exhausted", reserve: { accountIds: [RESERVED, SPARE] } });
});

test("a reserved primary cannot displace the only available recovery target over its project ceiling", () => {
  const observations = [codexWeekly(RESERVED, 88), codexWeekly(SPARE, 96)];
  const rows = [codexRow(RESERVED), codexRow(SPARE, { fallback: true })];
  for (const blocks of [true, false]) {
    const reserves = held(reserveStatus(RESERVED, blocks));
    const input = codexInput(observations, rows);
    const expected = blocks ? { kind: "available", accountId: SPARE } : { kind: "unavailable" };
    expect(selectProjectAccount({ ...input, reserves, requestedId: SPARE, requireCapacity: true })).toMatchObject(expected);
    expect(admitAutomaticAccountTarget({ ...input, reserves, targetId: SPARE })).toMatchObject(expected);
    expect(selectProjectAccount({ ...input, reserves })).toMatchObject({ kind: "available", accountId: blocks ? SPARE : RESERVED });
  }
});

test("seat rotation never ranks an account past its reserve", () => {
  const fresh = (accountId: string, used: number) => {
    const sample = codexWeekly(accountId, used);
    sample.limits!.session = { usedPercent: 10, resetsAt: CEILING_RESET };
    return sample;
  };
  const observations = [fresh(RESERVED, 20), fresh(SPARE, 50)];
  expect(selectProjectAccount(codexInput(observations, [], { ranking: "seat" }))).toEqual({ kind: "available", accountId: RESERVED });
  expect(selectProjectAccount(codexInput(observations, [], { ranking: "seat", reserves: held(reserveStatus(RESERVED, true)) })))
    .toEqual({ kind: "available", accountId: SPARE });
  expect(selectProjectAccount(codexInput(observations, [], { ranking: "seat", reserves: held(reserveStatus(RESERVED, true), reserveStatus(SPARE, true)) })))
    .toMatchObject({ kind: "exhausted", reserve: { accountIds: [RESERVED, SPARE] } });
});

test("a pinned account past its reserve is refused with the reason unless the operator pinned it", () => {
  const observations = [codexWeekly(RESERVED, 40), codexWeekly(SPARE, 60)];
  const reserves = held(reserveStatus(RESERVED, true));
  const rows = [codexRow(RESERVED), codexRow(SPARE)];
  // A pipeline stage's recorded account (forwarded) and an agent's explicit choice are refused.
  for (const choice of [{}, { requestedChoice: "explicit" }, { requireCapacity: true }]) {
    const refused = selectProjectAccount(codexInput(observations, rows, { reserves, requestedId: RESERVED, ...choice }));
    expect(refused).toMatchObject({ kind: "exhausted", allowedAccountIds: [RESERVED], resetsAt: CEILING_RESET - 3_600 });
    expect(refused.kind === "exhausted" && refused.reserve?.reason).toContain(RESERVED);
  }
  // The operator's own named choice goes ahead.
  expect(selectProjectAccount(codexInput(observations, rows, { reserves, requestedId: RESERVED, requestedChoice: "explicit", reserveExempt: true })))
    .toEqual({ kind: "available", accountId: RESERVED });
  // An agent's explicit pick outside the pool is still refused past the reserve.
  expect(selectProjectAccount(codexInput(observations, [codexRow(SPARE)], { reserves, requestedId: RESERVED, requestedChoice: "explicit" })))
    .toMatchObject({ kind: "exhausted", reserve: { accountIds: [RESERVED] } });
});

test("continuity for work already running on an account past its reserve passes, and so does a stage pin the operator set", () => {
  const observations = [codexWeekly(RESERVED, 88), codexWeekly(SPARE, 60)];
  const reserves = held(reserveStatus(RESERVED, true));
  const rows = [codexRow(RESERVED), codexRow(SPARE)];
  // A finished cloud stage re-checks its own account before applying its diff.
  expect(selectProjectAccount(codexInput(observations, rows, { reserves, requestedId: RESERVED, requireCapacity: false, reserveExempt: true })))
    .toEqual({ kind: "available", accountId: RESERVED });
  // The same check without the exemption is the new-launch refusal.
  expect(selectProjectAccount(codexInput(observations, rows, { reserves, requestedId: RESERVED, requireCapacity: false })))
    .toMatchObject({ kind: "exhausted", reserve: { accountIds: [RESERVED] } });
  // A forwarded stage pin the operator set, on a fresh launch and on a capacity-checked relaunch.
  for (const choice of [{}, { requireCapacity: true }]) {
    expect(selectProjectAccount(codexInput(observations, rows, { reserves, requestedId: RESERVED, reserveExempt: true, ...choice })))
      .toEqual({ kind: "available", accountId: RESERVED });
  }
  // The exemption covers only the named account: unpinned work still skips it.
  expect(selectProjectAccount(codexInput(observations, rows, { reserves, reserveExempt: true }))).toEqual({ kind: "available", accountId: SPARE });
});

test("an automatic move under rate-limit pressure parks on a target past its reserve, bound project or not", () => {
  const observations = [codexWeekly(RESERVED, 40), codexWeekly(SPARE, 60)];
  const admit = (bindings: AccountProjectBinding[], reserves: ReadonlyMap<string, ReserveStatus>, project: string | null = ATLAS) =>
    admitAutomaticAccountTarget({ project, engine: "codex", targetId: RESERVED, observations, bindings, now: NOW, reserves });
  expect(admit([codexRow(RESERVED), codexRow(SPARE)], held())).toEqual({ kind: "available", accountId: RESERVED });
  expect(admit([codexRow(RESERVED), codexRow(SPARE)], held(reserveStatus(RESERVED, true))))
    .toMatchObject({ kind: "exhausted", allowedAccountIds: [RESERVED, SPARE], reserve: { accountIds: [RESERVED] } });
  expect(admit([], held(reserveStatus(RESERVED, true)), "project-unbound"))
    .toMatchObject({ kind: "exhausted", allowedAccountIds: [RESERVED], reserve: { accountIds: [RESERVED] } });
  // Placement of running work is continuity: a send never moves it, reserve or not.
  expect(placedAccountHolds({ ...codexInput(observations, [codexRow(RESERVED), codexRow(SPARE)]), accountId: RESERVED, reserves: held(reserveStatus(RESERVED, true)) })).toBe(true);
});

test("the installed reserve record is read when no verdicts are passed", () => {
  const observations = [codexWeekly(RESERVED, 90), codexWeekly(SPARE, 60)];
  const reserves = [{ engine: "codex" as const, accountId: RESERVED, shape: "ceiling" as const, percent: 85, daytime: null, updatedAt: "2026-08-30T00:00:00.000Z" }];
  const statuses = accountReserveStatuses("codex", [RESERVED, SPARE], observations, NOW, null, reserves);
  expect(selectProjectAccount(codexInput(observations, [], { reserves: statuses }))).toEqual({ kind: "available", accountId: SPARE });
});

test("Claude-only work moves to another Claude account past a reserve, and parks with the reason when none has room", () => {
  const claudeWeekly = (accountId: string, used: number): DurableQuotaObservation => {
    const sample = observation(accountId, 5, CEILING_RESET);
    sample.limits!.weekly = { usedPercent: used, resetsAt: CEILING_RESET };
    return sample;
  };
  const stored = (accountId: string) => ({ engine: "claude" as const, accountId, shape: "ceiling" as const, percent: 85, daytime: null, updatedAt: "2026-08-30T00:00:00.000Z" });
  const observations = [claudeWeekly(RESERVED, 88), claudeWeekly(SPARE, 60)];
  const input = (reserves: ReadonlyMap<string, ReserveStatus>) => ({
    project: ATLAS, engine: "claude" as const, accounts: ACCOUNTS, observations, bindings: [binding(RESERVED), binding(SPARE)], preferredId: RESERVED, now: NOW, reserves,
  });
  const one = accountReserveStatuses("claude", [RESERVED, SPARE], observations, NOW, null, [stored(RESERVED)]);
  expect(selectProjectAccount(input(one))).toEqual({ kind: "available", accountId: SPARE });
  // A Codex reserve on the same id never fences Claude work.
  const codexOnly = accountReserveStatuses("claude", [RESERVED, SPARE], observations, NOW, null, [{ ...stored(RESERVED), engine: "codex" as const }]);
  expect(codexOnly.size).toBe(0);
  const spentSpare = [claudeWeekly(RESERVED, 88), claudeWeekly(SPARE, 86)];
  const both = accountReserveStatuses("claude", [RESERVED, SPARE], spentSpare, NOW, null, [stored(RESERVED), stored(SPARE)]);
  const parked = selectProjectAccount({ ...input(both), observations: spentSpare });
  expect(parked).toMatchObject({ kind: "exhausted", allowedAccountIds: [RESERVED, SPARE], reserve: { accountIds: [RESERVED, SPARE] } });
  expect(parked.kind === "exhausted" && parked.reserve?.reason).toContain("claude account");
});
