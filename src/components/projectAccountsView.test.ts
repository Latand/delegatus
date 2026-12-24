import { expect, test } from "bun:test";

import type { AccountOption } from "@/hooks/useEngineAccounts";

import { weekLinePoints } from "./AccountWeekLine";
import { accountObstacle, choiceAllows, parseProjectAccountsView, projectChoice, toggledChoice, type ProjectAccountsEngineView } from "./projectAccountsView";

const PROJECT = "project-atlas";
const view = (over: Partial<ProjectAccountsEngineView> = {}): ProjectAccountsEngineView => ({
  engine: "claude", nextChosenAccountId: null, launchable: true, restricted: true, allowed: [], carrying: [], idle: false, accounts: [], bound: ["a"], workspace: null, named: [], unfit: [], ...over,
});
const account = (over: Partial<AccountOption> = {}): AccountOption => ({
  id: "a", label: "A", kind: "managed", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null, ...over,
});

test("a malformed payload parses to no view, and a malformed block claims nothing", () => {
  expect(parseProjectAccountsView(null)).toBeNull();
  expect(parseProjectAccountsView({ project: PROJECT })).toBeNull();
  expect(parseProjectAccountsView({ project: PROJECT, engines: { claude: {
    restricted: "yes", allowed: 4, bound: [], workspace: "all", named: [{ accountId: "a", at: "soon" }], unfit: [{ accountId: "a", reason: "tired" }],
  } } })).toEqual({ project: PROJECT, engines: [view({ restricted: false, bound: null })] });
});

test("the parser keeps the forecast, the lists, who named an account and why one cannot work", () => {
  const block = view({ nextChosenAccountId: "a", launchable: false, allowed: [{ accountId: "a", label: "A" }], workspace: ["a", "b"],
    named: [{ accountId: "b", at: "2026-12-21T13:06:00.000Z", actor: "agent", how: "move" }], unfit: [{ accountId: "c", reason: "subscription_ended" }] });
  expect(parseProjectAccountsView({ project: PROJECT, engines: { claude: block } })?.engines).toEqual([block]);
});

test("taking one account out of any keeps the others, and naming every account is still a list", () => {
  const any = projectChoice(view({ bound: null, restricted: false }), undefined);
  expect(any.ids).toBeNull();
  expect(["a", "b", "new"].every((id) => choiceAllows(any, id))).toBe(true);
  expect(toggledChoice(any, "b", ["a", "b", "c"])).toEqual(["a", "c"]);
  const most = projectChoice(view({ bound: ["a", "c"] }), undefined);
  const every = toggledChoice(most, "b", ["a", "b", "c"])!;
  expect(every).toEqual(["a", "c", "b"]);
  expect(choiceAllows({ ...most, ids: every }, "new")).toBe(false);
});

test("the last account of the catalog cannot be taken out, whatever retired account the list still names", () => {
  expect(toggledChoice(projectChoice(view({ bound: ["a"] }), undefined), "a", ["a", "b"])).toBeNull();
  expect(toggledChoice(projectChoice(view({ bound: ["a", "retired"] }), undefined), "a", ["a", "b"])).toBeNull();
  expect(toggledChoice(projectChoice(view({ bound: null }), undefined), "a", ["a"])).toBeNull();
  /* A retired account stays on record while others are moved. */
  expect(toggledChoice(projectChoice(view({ bound: ["a", "retired"] }), undefined), "b", ["a", "b"])).toEqual(["a", "retired", "b"]);
});

test("a project without a list follows its workspace, and its own list stays inside the workspace's", () => {
  const inherited = projectChoice(view({ bound: null, workspace: ["a"] }), undefined);
  expect(inherited).toMatchObject({ inherited: true, ids: ["a"] });
  expect([choiceAllows(inherited, "a"), choiceAllows(inherited, "b")]).toEqual([true, false]);
  const within = projectChoice(view({ bound: ["a", "b"], workspace: ["a", "c"] }), undefined);
  expect(within.inherited).toBe(false);
  expect(["a", "b", "c"].map((id) => choiceAllows(within, id))).toEqual([true, false, false]);
  /* What is left would be only an account the workspace keeps out. */
  expect(toggledChoice(within, "a", ["a", "b", "c"])).toBeNull();
});

test("a drawn choice stands before its save lands, any account included", () => {
  expect(projectChoice(view(), ["b"]).ids).toEqual(["b"]);
  expect(projectChoice(view(), null).ids).toBeNull();
});

test("an account that cannot work says why, and an unchecked one is not accused of anything", () => {
  expect(accountObstacle(account(), [])).toBeNull();
  expect(accountObstacle(account({ authHealth: "unknown" }), [])).toBeNull();
  expect(accountObstacle(account({ authHealth: "signed_out" }), [])).toBe("signed_out");
  expect(accountObstacle(account({ authPresent: false }), [])).toBe("signed_out");
  expect(accountObstacle(account({ authHealth: "error" }), [])).toBe("auth_error");
  expect(accountObstacle(account({ loginPending: true, authPresent: false }), [])).toBe("pending");
  expect(accountObstacle(account(), [{ accountId: "a", reason: "subscription_ended" }])).toBe("subscription_ended");
  expect(accountObstacle(account(), [{ accountId: "b", reason: "no_subscription" }])).toBeNull();
  const provider = { baseUrl: "https://example.invalid", model: "m", smallFastModel: null };
  expect(accountObstacle(account({ provider, authHealth: "error" }), [])).toBe("provider_error");
  expect(accountObstacle(account({ provider }), [])).toBeNull();
});

test("the week's line runs from the window's start to the latest reading, and needs two of them", () => {
  const week = { windowStart: 100, resetsAt: 800, windowSeconds: 700, samples: [{ t: 50, remaining: 5 }, { t: 100, remaining: 100 }, { t: 200, remaining: 80 }, { t: 300, remaining: 50 }] };
  const points = weekLinePoints(week)!;
  expect(points.map((point) => point.x)).toEqual([2, 100, 198]);
  expect(points.map((point) => Number(point.y.toFixed(3)))).toEqual([2, 7.6, 16]);
  expect(weekLinePoints(null)).toBeNull();
  expect(weekLinePoints({ ...week, samples: week.samples.slice(0, 2) })).toBeNull();
  expect(weekLinePoints({ ...week, windowUnreported: true })).toBeNull();
});
