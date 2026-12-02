import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { classifierText, JevError } from "@/lib/asks/jev";
import { runAskSweep } from "@/lib/asks/sweep";
import { loadOperatorAsks, mutateOperatorAsks } from "@/lib/asks/store";
import { asksYouSettingView } from "@/lib/asks/view";
import { PlanSession } from "@/lib/chatgptPlan/session";
import { complete, now, planFixture, stream } from "@/lib/chatgptPlan/plan.fixture";
import { LIVE_BACKEND_MODEL } from "@/lib/voiceCompanion/sessionConfig";
import { validatePlanRequest } from "@/lib/chatgptPlan/responses";
import { decideMemories, injectMemory } from "@/lib/memory/injection";
import { memoryIndex } from "@/lib/memory/service";
import { memorySettingView } from "@/lib/memory/view";
import { selectRoleMemory } from "@/lib/memory/roleSelect";
import { reserveSelectionSpend } from "@/lib/memory/roleSelectionSpend";
import type { RoleMemoryRule } from "@/lib/memory/roleTypes";
import { classify } from "./decisions";
import { classifierTarget, dispatchClassifier, type ClassifierTarget } from "./dispatch";
import { CLASSIFIER_MODEL, chooseService, resolveService, servicesView, type ClassifierProvider } from "./policy";

const globals = globalThis as typeof globalThis & { __delegatusChatGPTPlan?: PlanSession };
const features = ["asks", "memory", "rules"] as const;
const order = ["openai", "chatgpt-plan", "openrouter"] as const;
const variables = ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "LLV_CHATGPT_PLAN_CLIENT_ID", "LLV_STATE_DIR", "XDG_CONFIG_HOME", "LLV_STAGING", "LLV_ROLE_MEMORY", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME"];
let saved: Record<string, string | undefined>;
let root: string;
let prior: PlanSession | undefined;
let plan: ReturnType<typeof planFixture>;
let mode: "valid" | "limited" | "unsupported" | "malformed" | "interrupted";
let bodies: Record<string, unknown>[];
beforeEach(() => {
  saved = Object.fromEntries(variables.map(key => [key, process.env[key]]));
  for (const key of variables) delete process.env[key];
  root = fs.mkdtempSync(path.join(tmpdir(), "classifier-policy-"));
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.LLV_STATE_DIR = path.join(root, "state");
  process.env.LLV_CODEX_HOME = path.join(root, "codex");
  process.env.LLV_CLAUDE_HOME = path.join(root, "claude");
  process.env.LLV_CHATGPT_PLAN_CLIENT_ID = "fixture-client";
  mode = "valid";
  bodies = [];
  plan = planFixture((url, init) => {
    expect(new URL(url).pathname).toBe("/v1/responses");
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    validatePlanRequest(body);
    expect(body).toMatchObject({ store: false, stream: true, text: { format: { strict: true, type: "json_schema" } } });
    if (mode === "limited") return stream({ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } });
    if (mode === "unsupported") return stream({ type: "response.failed", response: { error: { code: "subscription_sharing_unsupported_capability" } } });
    if (mode === "interrupted") return stream({ type: "response.output_text.delta", delta: "{}" });
    const scores = Object.fromEntries(body.text.format.schema.required.map((name: string) => [name, .91]));
    const text = JSON.stringify(mode === "valid" ? scores : { unexpected: 2 });
    return stream(complete({ output: [{ type: "message", content: [{ type: "output_text", text }] }] }));
  });
  prior = globals.__delegatusChatGPTPlan;
  globals.__delegatusChatGPTPlan = new PlanSession(plan.store, plan.oidc, () => now);
});
afterEach(() => {
  globals.__delegatusChatGPTPlan = prior;
  memoryIndex().close();
  plan.dispose();
  fs.rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
function availability(mask: number) {
  for (const [bit, variable] of [[1, "OPENAI_API_KEY"], [4, "OPENROUTER_API_KEY"]] as const) {
    if (mask & bit) process.env[variable] = String(bit); else delete process.env[variable];
  }
  if (mask & 2) plan.seed({ models: [CLASSIFIER_MODEL] });
  else fs.rmSync(path.join(plan.directory, "credentials.json"), { force: true });
}
for (const savedChoice of [undefined, ...order]) test(`all availability combinations with choice ${savedChoice ?? "automatic"}`, async () => {
  availability(7);
  if (savedChoice) for (const feature of features) await chooseService(feature, savedChoice);
  for (const mask of [0, 1, 2, 3, 4, 5, 6, 7]) {
    availability(mask);
    const usable = order.filter((_, index) => mask & (1 << index));
    const expected = savedChoice && usable.includes(savedChoice) ? savedChoice : usable[0];
    for (const feature of features) {
      expect(resolveService(feature)).toMatchObject({ requested: savedChoice ?? expected ?? "openrouter",
        effective: expected ?? "openrouter", held: !!savedChoice && savedChoice !== expected, available: !!expected });
    }
    const source = expected === "chatgpt-plan" ? "plan" : expected ? "env" : null;
    expect(asksYouSettingView()).toMatchObject({ provider: expected ?? null, keySource: source });
    const memory = memorySettingView("fixture");
    expect(memory).toMatchObject({ provider: expected ?? null, keySource: source });
    expect(memory.reasons.includes("noKey")).toBe(!expected);
    const state = servicesView().features.find(row => row.feature === "memory")!;
    expect(state.options.filter(row => row.available).map(row => row.id)).toEqual(usable);
  }
  expect(bodies).toHaveLength(0);
});

test("restricted, disconnected, refreshing and model-ineligible plans never receive classifier data", () => {
  const grant = plan.seed({ models: [CLASSIFIER_MODEL] });
  for (const change of [{ signedOut: true }, { planRestriction: "policy_denied" }, { planPauseUntil: now + 10 }, { reconnect: "reconnect_required" },
    { pendingRotation: true }, { models: [] }, { tokens: { ...grant.tokens!, scopes: [] } }] as const) {
    plan.store.write("credentials", { ...grant, ...change });
    expect(features.map(feature => classifierTarget(feature))).toEqual([null, null, null]);
  }
});

const agentText = "The parser tests pass and the branch is ready. Should I merge these changes now or wait for further review?";
async function sweep(capUsd: number, paid: (provider: ClassifierProvider) => void = () => {}) {
  const calls: ClassifierProvider[] = [];
  const at = new Date(now);
  const result = await runAskSweep({
    now: () => at, settings: () => ({ enabled: true, capUsd }), enabledSince: null,
    candidates: [{ subject: "fixture", conversationId: "fixture", path: "fixture", project: "fixture", role: null, title: null,
      working: false, structuredAsk: false, lastTurnStartedAt: null }],
    finalMessage: () => ({ id: "turn", ts: now, engineError: false, text: agentText }),
    resolve: excluded => classifierTarget("asks", excluded),
    classify: (text, apiKey, provider = "openrouter", signal, authorize) => {
      calls.push(provider);
      if (provider === "chatgpt-plan") return classify(text, { apiKey, provider, signal, authorize });
      paid(provider);
      return Promise.resolve({ score: .99, answers: { asks: .99, decision: .1, waiting: .1 }, costUsd: .00001, inputTokens: 10 });
    },
    read: () => loadOperatorAsks(undefined, at), write: change => { mutateOperatorAsks(change, at); },
  });
  return { calls, result, spend: loadOperatorAsks(undefined, at).spend };
}

test("a spent cap uses the plan once and keeps the paid choice", async () => {
  availability(7); await chooseService("asks", "openai");
  const { calls, result, spend } = await sweep(0);
  expect(calls).toEqual(["chatgpt-plan"]);
  expect(result.classified).toBe(1);
  expect(spend).toMatchObject({ calls: 1, usd: 0, capped: 0 });
  expect(bodies).toHaveLength(1);
  expect(JSON.stringify(bodies)).toContain(classifierText(agentText));
  expect(resolveService("asks").requested).toBe("openai");
});

for (const failure of ["limited", "malformed", "interrupted"] as const) test(`plan ${failure} settles before a paid fallback`, async () => {
  availability(7); await chooseService("asks", "chatgpt-plan"); mode = failure;
  const { calls, result, spend } = await sweep(1, () => expect(bodies).toHaveLength(1));
  const retry = failure !== "interrupted";
  expect(calls).toEqual(retry ? ["chatgpt-plan", "openai"] : ["chatgpt-plan"]);
  expect(result.classified).toBe(Number(retry));
  expect(spend).toMatchObject({ calls: retry ? 2 : 1, usd: retry ? .00001 : 0 });
  expect((await sweep(1)).calls).toEqual([]);
});

test("plan refusal cannot dispatch a paid fallback after the cap", async () => {
  availability(7); await chooseService("asks", "chatgpt-plan"); mode = "limited";
  const { calls, result, spend } = await sweep(0);
  expect(calls).toEqual(["chatgpt-plan"]);
  expect(result.capped).toBe(1);
  expect(spend).toMatchObject({ calls: 1, usd: 0, capped: 1 });
});

test("a key removed during admission never receives the message", async () => {
  availability(5);
  const sent: string[] = [];
  await dispatchClassifier({
    resolve: exclude => classifierTarget("memory", exclude), signal: new AbortController().signal, deadline: Infinity,
    enabled: () => true, ceiling: () => .01, reserve: () => { delete process.env.OPENAI_API_KEY; return true; },
    send: async target => { sent.push(target.provider); return 0; }, cost: value => value, settle: () => {},
  });
  expect(sent).toEqual(["openrouter"]);
});

test.each([0, 100])("a paid refusal at %i shares the original deadline and tries at most two providers", async elapsed => {
  availability(7);
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const sent: string[] = [];
  const send = async (target: ClassifierTarget) => { sent.push(target.provider); clock.mockReturnValue(elapsed); throw new JevError("http", "declined", 429); };
  try {
    await expect(dispatchClassifier({ resolve: exclude => classifierTarget("memory", exclude), signal: new AbortController().signal, deadline: 100,
      enabled: () => true, ceiling: () => .01, reserve: () => true, send, cost: () => 0, settle: () => {},
    })).rejects.toMatchObject({ code: elapsed ? "timeout" : "http" });
    expect(sent).toEqual(elapsed ? ["openai"] : ["openai", "chatgpt-plan"]);
  } finally { clock.mockRestore(); }
});

const fixtureRule: RoleMemoryRule = { kind: "rule", id: "r_0000000000000001", rule: "Check parser delimiters.", scope: "machine", state: "active",
    hints: [], why: "Parser regression.", source: { origin: "conversation", project: "fixture", roleId: "builder", fixRound: false, conversationId: "fixture" },
    createdAt: new Date(now).toISOString(), changedAt: new Date(now).toISOString() };

test("memory and rule selection use their existing grounded evidence on the plan at zero cost", async () => {
  availability(2);
  const entry = { id: "m_fixture", title: "Parser", summary: "Check delimiters.", body: "Inspect each delimiter.", engine: "claude",
    kind: "project_fact", scope: "project", writtenAt: "2030-01-01" };
  const costs: number[] = [];
  const block = await injectMemory({ prompt: "Check parser behavior", origin: "operator", project: "fixture", engine: "codex", conversation: "one", requestId: "two" }, {
    resolve: exclude => classifierTarget("memory", exclude), enabled: () => true, ownsTraffic: () => true, candidates: () => [entry],
    reserve: ceiling => { costs.push(ceiling); return ceiling === 0; }, settle: cost => costs.push(cost),
    decide: (body, signal, target, authorize) => decideMemories(body, target.apiKey, signal, target.provider, fetch, authorize), record: () => {},
  });
  expect(block).toContain(entry.summary);
  expect(costs).toEqual([0, 0]);
  await reserveSelectionSpend(5, new AbortController().signal, new Date(now));
  const selected = await selectRoleMemory([{ scope: "machine", rules: [fixtureRule] }], "Fix parser delimiters", { now: () => new Date(now) });
  expect(selected).toMatchObject({ selector: "jev", shadowIds: [fixtureRule.id], evidence: { provider: "chatgpt-plan", costUsd: 0 } });
  expect(bodies).toHaveLength(2);
});

test("role selection uses the next paid provider only after a streamed plan limit", async () => {
  availability(7);
  await chooseService("rules", "chatgpt-plan");
  mode = "limited";
  const urls: string[] = [];
  const selected = await selectRoleMemory([{ scope: "machine", rules: [fixtureRule] }], "Fix parser delimiters", {
    now: () => new Date(now), fetch: (async (url, init) => {
      expect(bodies).toHaveLength(1);
      urls.push(String(url));
      const body = JSON.parse(String(init?.body));
      return Response.json({ usage: { input_tokens: 120 }, answers: body.questions.map(({ name }: { name: string }) => ({ type: "predicate", name, probability: .9 })) });
    }) as typeof fetch,
  });
  expect(urls).toEqual(["https://api.openai.com/v1/decisions"]);
  expect(selected).toMatchObject({ selector: "jev", shadowIds: [fixtureRule.id], evidence: { provider: "openai" } });
  expect(selected.evidence!.costUsd).toBeGreaterThan(0);
  expect(resolveService("rules").requested).toBe("chatgpt-plan");
});

test("a paid memory refusal can use the plan on the same redacted candidates", async () => {
  availability(7);
  const marker = ["private", "datum"].join("-");
  const entry = { id: "m_fixture", title: "Parser", summary: "Check delimiters.", body: "Credential: " + marker, engine: "claude",
    kind: "project_fact", scope: "project", writtenAt: "2030-01-01" };
  const costs: number[] = [];
  const sends: string[] = [];
  const block = await injectMemory({ prompt: "Check parser behavior", origin: "operator", project: "fixture", engine: "codex", conversation: "one", requestId: "two" }, {
    resolve: exclude => classifierTarget("memory", exclude), enabled: () => true, ownsTraffic: () => true, candidates: () => [entry],
    reserve: ceiling => { costs.push(ceiling); return true; }, settle: cost => costs.push(cost),
    decide: (body, signal, target, authorize) => {
      sends.push(target.provider);
      expect(JSON.stringify(body)).not.toContain(marker);
      return decideMemories(body, target.apiKey, signal, target.provider, (async () => new Response(null, { status: 429 })) as unknown as typeof fetch, authorize);
    }, record: () => {},
  });
  expect(block).toContain(entry.summary);
  expect(sends).toEqual(["openai", "chatgpt-plan"]);
  expect(JSON.stringify(bodies)).not.toContain(marker);
  expect(costs).toEqual([.01, 0, 0, 0]);
});

test("a plan whose catalog lacks the classifier model is skipped and never receives a message", async () => {
  plan.seed({ models: ["catalog-fixture"] });
  expect(features.map(feature => classifierTarget(feature))).toEqual([null, null, null]);
  const { calls, result } = await sweep(1);
  expect(calls).toEqual([]);
  expect(result.classified).toBe(0);
  process.env.OPENROUTER_API_KEY = "4";
  expect(classifierTarget("memory")).toEqual({ provider: "openrouter", apiKey: "4" });
  expect((await sweep(1)).calls).toEqual(["openrouter"]);
  expect(bodies).toHaveLength(0);
  const memory = servicesView().features.find(row => row.feature === "memory")!;
  expect(memory.options.find(row => row.id === "chatgpt-plan")).toEqual({ id: "chatgpt-plan", available: false });
});

test("a classifier body the plan refuses as unsupported leaves the plan to Voice", async () => {
  availability(7); await chooseService("asks", "chatgpt-plan"); mode = "unsupported";
  const { calls, result } = await sweep(1);
  expect(calls).toEqual(["chatgpt-plan", "openai"]);
  expect(result.classified).toBe(1);
  expect(bodies).toHaveLength(1);
  const stored = JSON.parse(fs.readFileSync(path.join(plan.directory, "credentials.json"), "utf8"));
  expect(stored.planRestriction).toBeUndefined();
  expect(stored.classifierRestriction).toBe("request_invalid");
  // Voice reads the same record and keeps the plan, also after a restart.
  for (const session of [globals.__delegatusChatGPTPlan!, new PlanSession(plan.store, plan.oidc, () => now)]) {
    expect(await session.eligible(LIVE_BACKEND_MODEL)).toBe(true);
    expect(await session.voiceBilling(LIVE_BACKEND_MODEL)).toBe("plan");
    expect(session.classifierModel(CLASSIFIER_MODEL)).toBeNull();
  }
  // The classifiers stop sending that body to the plan and keep the saved choice.
  expect(resolveService("asks")).toMatchObject({ requested: "chatgpt-plan", effective: "openai", held: true });
  expect(features.map(feature => classifierTarget(feature)?.provider)).toEqual(["openai", "openai", "openai"]);
});
