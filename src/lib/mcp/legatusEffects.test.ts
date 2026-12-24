import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { ownFixtureChild, reapFixtureChildren } from "./ownedFixtureChildren";
import * as fixture from "./legatusAuthority.fixture";

/*
 * What a Legatus call sets off outside the stores happens once, or not at all:
 * an agent's launch over a crash, an agent's control over a grant that ends on
 * the way, a provider's reset and the paid-spending choice over a lost answer.
 */

const { LEGATUS, legatusSwitch, ORCHESTRATORS, rig, sandbox, seat, seatedProject, seatedProjectDir, SUCCESSOR, wire, WORKER } = fixture;
const { defaultModelFor } = await import("@/lib/agent/models");
const { agentRegistry } = await import("@/lib/agent/registry");
const { projectForCwd } = await import("@/lib/scanner/describe");
const { mcpSpawnAttemptId } = await import("./legatusTools");
const { listLegatusChanges } = await import("@/lib/orchestrator/legatusChanges");
const { reconcileLegatusChanges } = await import("@/lib/orchestrator/legatusReconcile");
const { pendingSeatAgenda } = await import("@/lib/monitor/seatAgenda");
const { applyConversationAction } = await import("@/lib/conversation/actions");
const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");
const { createManagedCodexAccount, listCodexAccounts, setCodexAccountSpendCredits } = await import("@/lib/accounts/codex");
const { CodexAppServerClient } = await import("@/lib/accounts/codexAppServer");
const { ManagedCodexRuntime, setManagedCodexRuntimeForTests } = await import("@/lib/accounts/codexRuntime");
const { readResetCreditJournal } = await import("@/lib/accounts/resetCreditJournal");

const reason = "The operator asked for it to be done today.";
const changesOf = (tool: string) => listLegatusChanges({ limit: 50 }).changes.filter(change => change.tool === tool);
const notices = (change: string) => pendingSeatAgenda(seatedProject, 50).filter(item => item.kind === "legatus-change" && item.ref === change);
let keys = 0;
const key = () => `effect-${keys += 1}`;

beforeEach(() => { delete wire.before; delete wire.after; seat(LEGATUS); legatusSwitch(true); });
afterAll(async () => {
  await reapFixtureChildren();
  setConversationHostDependenciesForTests(null);
  setManagedCodexRuntimeForTests(null);
  await fixture.closeFixture();
});

describe("a helper launch interrupted between its records", () => {
  const CRASH = 23;
  const script = `
    const { LEGATUS, launching, rig, wire } = await import(${JSON.stringify(path.join(import.meta.dir, "legatusAuthority.fixture.ts"))});
    const [cut, args] = process.argv.slice(1), crash = () => process.exit(${CRASH});
    if (cut === "before the launch is reserved") wire.before = crash;
    if (cut === "as the agent starts") launching.started = crash;
    if (cut === "before the answer is recorded") wire.after = async (_path, response) => { if (response.ok) { await launching.work; crash(); } return response; };
    console.log(JSON.stringify(await rig(LEGATUS, "launch-receipts.sqlite").call("spawn_agent", JSON.parse(args))));
    process.exit(0);
  `;
  async function crashed(cut: string, args: Record<string, unknown>): Promise<void> {
    const child = ownFixtureChild(Bun.spawn([process.execPath, "--eval", script, cut, JSON.stringify(args)], {
      cwd: path.resolve(import.meta.dir, "../../.."), env: { ...process.env, LEGATUS_FIXTURE_SANDBOX: sandbox }, stdout: "pipe", stderr: "pipe",
    }));
    const [exit, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exit !== CRASH) throw new Error(`the first attempt ended with ${exit}: ${output}\n${errors.slice(-2_000)}`);
  }
  const helper = (clientRequestId: string) => ({ clientRequestId, cwd: seatedProjectDir, engine: "claude", model: defaultModelFor("claude"), role: "builder", title: "Tidy the imports", managementReason: reason, prompt: "Tidy the imports in the parser module." });
  const later = () => Date.now() + 16 * 60_000;

  test.each(["as the agent starts", "before the answer is recorded"])("%s: the repeat names the one launch, and the current seat hears of it once", async cut => {
    seat(ORCHESTRATORS[0], seatedProject);
    const args = helper(key()), started = fixture.launches().length;
    await crashed(cut, args);
    const receipt = agentRegistry().spawnReceiptForClientAttempt(mcpSpawnAttemptId(args.clientRequestId))!;
    expect(fixture.launches().slice(started)).toEqual([receipt.launchId]);
    const [open] = changesOf("spawn_agent");
    expect(open).toMatchObject({ phase: "admitted", settledAt: null, designation: { conversationId: LEGATUS } });

    // The repeat comes from a new process over the same receipts, before and after the change is settled.
    expect(await rig(LEGATUS, "launch-receipts.sqlite").call("spawn_agent", args)).toMatchObject({ launchId: receipt.launchId });
    seat(ORCHESTRATORS[1], seatedProject);
    await reconcileLegatusChanges(agentRegistry(), 32);
    expect(changesOf("spawn_agent")[0]).toMatchObject({ id: open!.id, phase: "admitted" });
    await reconcileLegatusChanges(agentRegistry(), 32, later());
    await reconcileLegatusChanges(agentRegistry(), 32, later());
    expect(await rig(LEGATUS, "launch-receipts.sqlite").call("spawn_agent", args)).toMatchObject({ launchId: receipt.launchId });

    expect(fixture.launches().slice(started)).toEqual([receipt.launchId]);
    const settled = changesOf("spawn_agent").filter(change => change.id === open!.id);
    expect(settled).toMatchObject([{ phase: "accepted", project: seatedProject, reason, subject: { kind: "launch", id: receipt.launchId } }]);
    expect(notices(open!.id)).toHaveLength(1);
  }, 60_000);

  test("before the launch is reserved: nothing starts, the change ends refused and no seat is told", async () => {
    const args = helper(key()), started = fixture.launches().length;
    await crashed("before the launch is reserved", args);
    const [open] = changesOf("spawn_agent");
    await reconcileLegatusChanges(agentRegistry(), 32, later());
    expect(changesOf("spawn_agent")[0]).toMatchObject({ id: open!.id, phase: "refused" });
    expect(notices(open!.id)).toEqual([]);
    expect(fixture.launches()).toHaveLength(started);
  }, 60_000);

  test("a helper without a folder runs in Legatus's own, under Legatus's project", async () => {
    const { cwd: _cwd, ...args } = helper(key());
    const answer = await rig().call("spawn_agent", args);
    expect(answer).toMatchObject({ ok: true });
    await fixture.launching.work;
    const receipt = agentRegistry().spawnReceiptForClientAttempt(mcpSpawnAttemptId(args.clientRequestId))!;
    expect(receipt.launchProfile.cwd).toContain(path.join("legatus", fixture.legatusProject.split(":")[1]!, "work"));
    expect(projectForCwd(receipt.launchProfile.cwd!)).toBe(fixture.legatusProject);
    expect(changesOf("spawn_agent")[0]).toMatchObject({ phase: "accepted", subject: { kind: "launch", id: receipt.launchId } });
    // Another agent has to name a folder, as before.
    expect(await rig(WORKER).call("spawn_agent", { ...args, clientRequestId: key(), managementReason: undefined })).toMatchObject({ ok: false });
  }, 60_000);
});

describe("a grant that ends between admission and an agent's control", () => {
  const resumed: string[] = [];
  let entering: (() => void) | null = null;
  beforeEach(() => {
    resumed.length = 0;
    entering = null;
    setConversationHostDependenciesForTests({ applyConversationAction: request => {
      entering?.();
      return applyConversationAction(request, { registry: agentRegistry, structuredEnabled: () => false, dispatchStructuredControl: async () => null, onResumed: () => {},
        resumeConversation: async transcript => { resumed.push(transcript); return { ok: true, target: null, outcome: "resumed" }; } });
    } });
  });
  const resume = (clientRequestId: string) => ({ clientRequestId, conversationId: WORKER, action: "resume", managementReason: reason });

  test.each([
    ["rotated before the route", () => { wire.before = () => seat(SUCCESSOR); }],
    ["switched off before the route", () => { wire.before = () => legatusSwitch(false); }],
    ["switched off and on before the route", () => { wire.before = () => { legatusSwitch(false); legatusSwitch(true); }; }],
    ["rotated inside the route", () => { entering = () => seat(SUCCESSOR); }],
  ] as const)("%s: the call and its repeat are refused and nothing reaches the agent", async (_name, arrange) => {
    arrange();
    const legatus = rig(), args = resume(key());
    expect(await legatus.call("conversation_action", args)).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    delete wire.before;
    entering = null;
    expect(await legatus.call("conversation_action", args)).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    expect(resumed).toEqual([]);
    expect(changesOf("conversation_action")[0]).toMatchObject({ phase: "refused", subject: { kind: "agent", id: WORKER }, before: null, after: null });
  });

  test("a live grant acts once over a repeat", async () => {
    const legatus = rig(), args = resume(key());
    expect(await legatus.call("conversation_action", args)).toMatchObject({ ok: true });
    expect(await legatus.call("conversation_action", args)).toMatchObject({ ok: true, replayed: true });
    expect(resumed).toEqual([fixture.transcriptOf("worker")]);
    expect(changesOf("conversation_action")[0]).toMatchObject({ phase: "accepted", reason, designation: { conversationId: LEGATUS } });
  });
});

describe("one provider effect per request", () => {
  const RESET_AT = Math.floor(Date.now() / 1000) + 5 * 86_400;
  /** A provider that holds one reset and counts what it is asked for. */
  class Provider extends EventEmitter {
    readonly consumed: string[] = [];
    readonly stdin = { write: (line: string) => { this.answer(JSON.parse(line)); return true; }, end: () => undefined };
    readonly stdout = { on: (_event: string, listener: (chunk: string) => void) => this.on("stdout", listener) };
    readonly stderr = { on: () => this };
    kill(): boolean { return true; }
    private answer({ id, method, params }: { id?: number; method?: string; params?: { idempotencyKey?: string } }): void {
      if (id === undefined) return;
      const spent = this.consumed.length > 0;
      if (method === "account/rateLimitResetCredit/consume") this.consumed.push(params!.idempotencyKey!);
      const result = method === "account/read" ? { account: { type: "chatgpt", planType: "pro" }, requiresOpenaiAuth: false }
        : method === "account/rateLimits/read" ? { rateLimits: { primary: { usedPercent: spent ? 0 : 100, windowDurationMins: 10_080, resetsAt: RESET_AT }, secondary: null, planType: "pro" },
          rateLimitResetCredits: { availableCount: spent ? 0 : 1, credits: spent ? [] : [{ id: "credit-a", resetType: "codexRateLimits", status: "available", grantedAt: RESET_AT - 10 * 86_400, expiresAt: RESET_AT, title: "Reset", description: null }] } }
          : method === "account/rateLimitResetCredit/consume" ? { outcome: "reset" } : {};
      this.emit("stdout", `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    }
  }
  function provider(): Provider {
    const child = new Provider();
    setManagedCodexRuntimeForTests(new ManagedCodexRuntime({ startClient: async home =>
      CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }) }));
    return child;
  }
  function account(label: string): string {
    const created = createManagedCodexAccount(label);
    fs.writeFileSync(path.join(created.home, "auth.json"), "{}", { mode: 0o600 });
    return created.id;
  }
  const spends = (id: string) => listCodexAccounts().find(row => row.id === id)!.spendCredits === true;
  const act = (clientRequestId: string, args: Record<string, unknown>) => ({ clientRequestId, engine: "codex", managementReason: reason, ...args });
  const loseAnswer = () => { wire.after = () => { delete wire.after; return new Response("", { status: 502 }); }; };

  test.each([["answered", () => {}], ["lost", loseAnswer]] as const)("a limit reset whose answer is %s redeems one credit over its repeats", async (name, arrange) => {
    const asked = provider(), accountId = account(`Reset ${name}`), other = account(`Other ${name}`), legatus = rig(), args = act(key(), { action: "reset-limit", accountId });
    arrange();
    const first = await legatus.call("manage_accounts", args);
    expect(first.ok).toBe(name === "answered");
    expect(await legatus.call("manage_accounts", args)).toMatchObject({ ok: true });
    const [change] = changesOf("manage_accounts");
    expect(asked.consumed).toEqual([change!.id]);
    expect(change).toMatchObject({ phase: "accepted", action: "reset-limit", reason, subject: { kind: "reset-credit", accountId }, designation: { conversationId: LEGATUS } });
    expect(readResetCreditJournal().filter(entry => entry.accountId === accountId)).toMatchObject([{ idempotencyKey: change!.id, outcome: "reset", actor: { kind: "agent", conversationId: LEGATUS } }]);
    // A redeemed credit cannot be given back, and the record says so.
    expect(await legatus.call("legatus_changes", { clientRequestId: key(), action: "undo", changeId: change!.id, managementReason: reason })).toMatchObject({ ok: false, code: "not_undoable" });

    expect(await legatus.call("manage_accounts", { ...args, accountId: other })).toMatchObject({ ok: false });
    legatusSwitch(false);
    expect(await legatus.call("manage_accounts", args)).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    expect(await legatus.call("manage_accounts", act(key(), { action: "reset-limit", accountId: other }))).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    expect(asked.consumed).toHaveLength(1);
  });

  test("a grant that ends on the way to the provider redeems nothing", async () => {
    const asked = provider(), accountId = account("Never asked"), legatus = rig(), args = act(key(), { action: "reset-limit", accountId });
    wire.before = () => legatusSwitch(false);
    expect(await legatus.call("manage_accounts", args)).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    delete wire.before;
    expect(await legatus.call("manage_accounts", args)).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    expect(asked.consumed).toEqual([]);
    expect(changesOf("manage_accounts")[0]).toMatchObject({ phase: "refused", subject: { kind: "reset-credit", accountId } });
  });

  test("a paid-spending choice whose answer is lost is made once: its repeat never undoes what the operator set since", async () => {
    const accountId = account("Spending"), other = account("Other spending"), legatus = rig(), args = act(key(), { action: "spend-credits", accountId, enabled: true });
    loseAnswer();
    expect(await legatus.call("manage_accounts", args)).toMatchObject({ ok: false });
    expect(spends(accountId)).toBe(true);
    const [change] = changesOf("manage_accounts");
    expect(change).toMatchObject({ phase: "accepted", before: { spendCredits: false }, after: { spendCredits: true }, reason });
    setCodexAccountSpendCredits(accountId, false);
    expect(await legatus.call("manage_accounts", args)).toMatchObject({ ok: true });
    expect(spends(accountId)).toBe(false);

    expect(await legatus.call("manage_accounts", { ...args, accountId: other })).toMatchObject({ ok: false });
    legatusSwitch(false);
    expect(await legatus.call("manage_accounts", act(key(), { action: "spend-credits", accountId: other, enabled: true }))).toMatchObject({ ok: false, code: "legatus_authority_ended" });
    expect(spends(other)).toBe(false);
    expect(changesOf("manage_accounts")).toHaveLength(changesOf("manage_accounts").filter(row => row.phase !== "admitted").length);
  });
});
