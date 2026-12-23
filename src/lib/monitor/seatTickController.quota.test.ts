import { expect, test, fs, path, SANDBOX, runSeatTickCheck, setAgentRegistryForTests, emptyLaunchProfile, PROJECT, NOW, MINUTE, harness, OPEN_LANE, OVERDUE, RuntimeJournal, journalClient, Database, AgentRegistry, defaultSeatTickSettings } from "./seatTickController.fixture";
import { setSystemTime } from "bun:test";
import { createManagedClaudeAccount } from "@/lib/accounts/claude";
import { createManagedCodexAccount } from "@/lib/accounts/codex";
import { readClaudeAccountDecisions } from "@/lib/accounts/claudeAccountDecisions";
import type { DurableQuotaObservation, ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { bindAccountToProject } from "@/lib/accounts/projectBindings";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { defaultSeatQuotaRecoveryPorts, readSeatQuotaObligation, recoverSeatQuotaFromTick } from "./seatQuotaRecovery";
import { defaultSeatTickSources } from "./seatTickSources";

type Engine = "claude" | "codex";
type Window = { usedPercent: number; ageMs?: number } | null;
const RESET = (NOW + 60 * MINUTE) / 1000;
const iso = (at: number) => new Date(at).toISOString();

/** A project seat on its own account and one more allowed account, over the
 * real registry, seat store, selector and quota recovery. `restarted` opens
 * what an earlier process left in `root`. */
function quotaSeat(engine: Engine, root: string, options: { restarted?: boolean; exitAfterTelegram?: boolean } = {}) {
  process.env.LLV_STATE_DIR = path.join(root, "state");
  process.env.LLV_CLAUDE_HOME = path.join(root, "legacy-claude");
  process.env.LLV_CODEX_HOME = path.join(root, "legacy-codex");
  const registry = new AgentRegistry(path.join(root, "registry.json"));
  const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"), { structuredHosts: true });
  setAgentRegistryForTests(registry);
  const transcript = path.join(root, "seat.jsonl");
  const telegramLog = path.join(root, "telegram.jsonl");
  const model = engine === "claude" ? "opus" : "gpt-5.6-sol";
  const sample = (accountId: string, weekly: Window, session: Window, at = Date.now()) => {
    const window = (value: Window) => value && { usedPercent: value.usedPercent, resetsAt: RESET,
      ...(value.ageMs === undefined ? {} : { observedAt: (at - value.ageMs) / 1000, source: "live" as const }) };
    registry.recordQuotaObservations([{ engine, accountId, authenticated: true, observedAt: iso(at), authCheckedAt: iso(at), bootId: "fixture",
      limits: { session: window(session), weekly: window(weekly), plan: null, capturedAt: at / 1000 },
      provenance: { source: "live", reason: null, staleSince: null } } as DurableQuotaObservation]);
  };
  if (!options.restarted) {
    for (const id of ["own", "spare"]) {
      const account = engine === "claude" ? createManagedClaudeAccount(id, undefined, { id }) : createManagedCodexAccount(id, { id });
      fs.writeFileSync(path.join(account.home, engine === "claude" ? ".credentials.json" : "auth.json"), "{}", { mode: 0o600 });
      expect(bindAccountToProject(engine, id, PROJECT, () => iso(NOW)).ok).toBe(true);
    }
    fs.writeFileSync(transcript, "");
  }
  /** One delivered request and how its turn ended. */
  const turn = (key: string, startedAt: number, ending: "answered" | "refused") => {
    const endedAt = startedAt + 1000;
    const text = `Inspect ${key}.`;
    const rows = engine === "claude" ? [
      { type: "user", timestamp: iso(startedAt), message: { role: "user", content: text } },
      ending === "answered"
        ? { type: "assistant", timestamp: iso(endedAt), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Inspected." }] } }
        : { type: "assistant", timestamp: iso(endedAt), isApiErrorMessage: true, error: "rate_limit",
          message: { role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your weekly limit" }] } },
    ] : [
      { type: "event_msg", timestamp: iso(startedAt), payload: { type: "user_message", message: text } },
      { type: "event_msg", timestamp: iso(startedAt), payload: { type: "task_started" } },
      { type: "event_msg", timestamp: iso(endedAt), payload: { type: "task_complete",
        ...(ending === "answered" ? { last_agent_message: "Inspected." } : { error: { message: "usage limit", codex_error_info: "usage_limit_exceeded" } }) } },
    ];
    fs.appendFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    registry.reconcileConversations([{ engine, path: transcript, accountId: "own", launchProfile: emptyLaunchProfile({ cwd: root, project: PROJECT, model }),
      turn: { state: "terminal", source: "assistant", terminalAt: iso(endedAt) }, observedAt: iso(endedAt) }]);
    const conversationId = registry.conversationForPath(transcript)!.id;
    const now = Date.now();
    setSystemTime(startedAt - 1);
    const held = registry.holdDelivery(conversationId, text, key, "text", [], null, { operationId: `${key}-operation` });
    setSystemTime(startedAt);
    registry.recordDeliveryOutcome(held.id, "delivered");
    setSystemTime(now);
    return conversationId;
  };
  const seated = () => {
    const conversationId = registry.conversationForPath(transcript)!.id;
    beginOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "seat", mandate: "Coordinate the work.", mode: "existing", engine, model, now: iso(NOW - 30 * MINUTE) });
    if (completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "seat", conversationId, path: transcript, now: iso(NOW - 30 * MINUTE) }).kind !== "activated") throw new Error("the seat was not designated");
  };
  const client = { ...journalClient(journal), readSnapshot: async () => journal.snapshot() };
  const ports = defaultSeatQuotaRecoveryPorts(() => client as never);
  const continuations: string[] = [];
  ports.send = async (request, allowed) => {
    if (!await allowed()) return;
    continuations.push(request.text);
    const held = registry.holdDelivery(request.conversationId as ViewerConversationId, request.text, request.clientMessageId!, "text", [], null,
      { operationId: request.operationId!, origin: request.origin });
    registry.recordDeliveryOutcome(held.id, "delivered");
  };
  const moves: string[] = [];
  const settings: ReturnType<typeof defaultSeatTickSettings> = { ...defaultSeatTickSettings(PROJECT), autoRotate: { enabled: false, thresholdPercent: 60, updatedAt: iso(NOW), setBy: { kind: "gateway", project: null, conversationId: null, seatEpoch: null }, why: null } };
  const stateFile = path.join(root, "seat-tick.json");
  const rig = harness({ registry, settings, stateFile, pipelines: OPEN_LANE,
    ...(options.restarted ? {} : { state: OVERDUE }) });
  rig.deps.sources!.seatFor = orchestratorSeatFor;
  rig.deps.sources!.now = Date.now;
  rig.deps.sources!.recoverQuota = (project, _rotate, report, _ports, reconcile, refusal) => recoverSeatQuotaFromTick(project,
    async body => { moves.push(String(body.accountId)); return { status: 503, body: { ok: false, error: "fixture launch refused" } }; }, report, ports, reconcile, refusal);
  rig.deps.mcpHealth = () => ({ status: "healthy", detail: "fixture" });
  rig.deps.seatAuth = { telegram: async input => {
    fs.appendFileSync(telegramLog, `${JSON.stringify({ id: input.clientRequestId, text: input.text })}\n`);
    if (options.exitAfterTelegram) process.exit(0);
    return { chat: "owner", chatId: "1", messageIds: [1], sentAt: iso(Date.now()) } as never;
  } };
  return {
    rig, sample, turn, seated, moves, continuations,
    tick: () => runSeatTickCheck(PROJECT, rig.deps),
    /** What the owner's chat received: the bot posts one message per request id. */
    telegram: () => {
      const rows = fs.existsSync(telegramLog) ? fs.readFileSync(telegramLog, "utf8").trim().split("\n").map(row => JSON.parse(row) as { id: string; text: string }) : [];
      return [...new Map(rows.map(row => [row.id, row.text])).values()];
    },
    legatus: () => {
      const db = new Database(path.join(root, "state", "state.sqlite"), { readonly: true });
      try { return db.query<{ source_project: string; text: string }, []>("SELECT source_project, text FROM seat_agenda WHERE kind = 'seat-wakes' ORDER BY seq").all(); }
      finally { db.close(); }
    },
    close: () => { journal.close(); registry.close(); setAgentRegistryForTests(null); },
  };
}

async function isolated(run: (root: string) => Promise<void>) {
  const names = ["LLV_STATE_DIR", "LLV_CLAUDE_HOME", "LLV_CODEX_HOME"] as const;
  const previous = names.map(name => [name, process.env[name]] as const);
  const root = fs.mkdtempSync(path.join(SANDBOX, "seat-quota-"));
  setSystemTime(NOW);
  try { await run(root); }
  finally {
    setSystemTime();
    for (const [name, value] of previous) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const RESTARTED = process.env.LLV_SEAT_QUOTA_RESTART;
if (RESTARTED) {
  /* The body of a restarted Viewer, run by the test below in its own process. */
  test("restarted seat check", async () => {
    const { engine, root, at, exitAfterTelegram } = JSON.parse(RESTARTED) as { engine: Engine; root: string; at: number; exitAfterTelegram: boolean };
    setSystemTime(at);
    const seat = quotaSeat(engine, root, { restarted: true, exitAfterTelegram });
    try { await seat.tick(); } finally { seat.close(); setSystemTime(); }
  });
} else {
  const STALE = 10 * MINUTE;
  test.each([
    ["a live weekly window and no session window", { usedPercent: 58 }, null, true],
    ["no weekly window", null, { usedPercent: 10 }, false],
    ["a stale weekly window and no session window", { usedPercent: 58, ageMs: STALE }, null, false],
    ["an invalid weekly window and no session window", { usedPercent: 158 }, null, false],
    ["a stale session window", { usedPercent: 58 }, { usedPercent: 10, ageMs: STALE }, false],
    ["an invalid session window", { usedPercent: 58 }, { usedPercent: -1 }, false],
  ] as const)("a Codex seat at 95%% and a spare account with %s", (_name, weekly, session, target) => isolated(async root => {
    const seat = quotaSeat("codex", root);
    try {
      seat.turn("first", NOW - 3000, "answered");
      seat.seated();
      seat.sample("own", { usedPercent: 95 }, null);
      seat.sample("spare", weekly, session);
      const record = await seat.tick();
      expect(seat.moves).toEqual(target ? ["spare"] : []);
      // Neither an unknown spare nor a refused move stops the seat's own wakes.
      expect(record?.verdict).toBe("wake");
      expect(seat.rig.sent).toHaveLength(1);
    } finally { seat.close(); }
  }));

  test("a Codex seat with no account to move to is woken until its provider refuses, and again once it answers", () => isolated(async root => {
    const seat = quotaSeat("codex", root);
    try {
      seat.turn("first", NOW - 3000, "answered");
      seat.seated();
      seat.sample("own", { usedPercent: 97 }, null);
      seat.sample("spare", { usedPercent: 100 }, null);
      expect((await seat.tick())?.verdict).toBe("wake");
      expect(seat.rig.sent).toHaveLength(1);

      const refusedAt = NOW + 61 * MINUTE;
      setSystemTime(refusedAt + 2000);
      seat.turn("second", refusedAt, "refused");
      seat.sample("own", { usedPercent: 97 }, null, refusedAt);
      seat.sample("spare", { usedPercent: 100 }, null);
      expect((await seat.tick())?.verdict).toBe("refused");
      expect(readSeatQuotaObligation(PROJECT)?.state).toBe("owed");
      expect(seat.rig.sent).toHaveLength(1);

      // The account answers again while it is still above the threshold.
      setSystemTime(refusedAt + 10 * MINUTE);
      seat.sample("own", { usedPercent: 96 }, null);
      seat.sample("spare", { usedPercent: 100 }, null);
      await seat.tick();
      expect(seat.continuations).toHaveLength(1);
      seat.turn("third", refusedAt + 11 * MINUTE, "answered");
      setSystemTime(refusedAt + 63 * MINUTE);
      seat.sample("own", { usedPercent: 96 }, null);
      expect((await seat.tick())?.verdict).toBe("wake");
      expect(seat.rig.sent).toHaveLength(2);
      expect(seat.moves).toEqual([]);
    } finally { seat.close(); }
  }));

  const restart = async (engine: Engine, root: string, at: number, exitAfterTelegram = false) => {
    const child = Bun.spawn([process.execPath, "test", "--timeout=60000", "./src/lib/monitor/seatTickController.quota.test.ts"], {
      cwd: process.cwd(), env: { ...process.env, LLV_SEAT_QUOTA_RESTART: JSON.stringify({ engine, root, at, exitAfterTelegram }) },
      stdout: "pipe", stderr: "pipe" });
    const [status, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (status !== 0) throw new Error(`the restarted seat check failed: ${output.slice(-4000)}`);
  };

  test.each(["codex", "claude"] as const)("a refused %s seat tells Legatus and the operator once when wakes stop and once when they resume, across restarts", engine => isolated(async root => {
    let seat = quotaSeat(engine, root);
    const service = ensureLegatusProject();
    beginOrchestratorSeatIntent({ project: service, conversationId: "conversation_legatus", clientRequestId: "legatus", mandate: "Review the agenda", mode: "existing", now: iso(NOW) });
    completeOrchestratorSeatIntent({ project: service, conversationId: "conversation_legatus", clientRequestId: "legatus", path: null, now: iso(NOW) });
    // A Claude refusal already asks the operator in a decision form.
    const formed = engine === "claude";
    try {
      seat.turn("first", NOW - 3000, "refused");
      seat.seated();
      seat.sample("own", { usedPercent: 100 }, null);
      seat.sample("spare", { usedPercent: 100 }, null);
      seat.close();

      // The first check dies right after the owner's message was posted.
      if (!formed) await restart(engine, root, NOW, true);
      await restart(engine, root, NOW + MINUTE);
      seat = quotaSeat(engine, root, { restarted: true });
      setSystemTime(NOW + 5 * MINUTE);
      expect((await seat.tick())?.verdict).toBe("refused");
      expect(readClaudeAccountDecisions()).toHaveLength(formed ? 1 : 0);
      expect(seat.telegram()).toHaveLength(formed ? 0 : 1);
      expect(seat.legatus()).toHaveLength(1);
      for (const text of [...seat.telegram(), seat.legatus()[0]!.text]) {
        expect(text).toContain("«own»");
        expect(text).toMatch(/28[./]08 13:00/);
      }
      expect(seat.legatus()[0]).toMatchObject({ source_project: PROJECT });

      // The provider's reset passes, the retained request is answered and wakes go on.
      setSystemTime(NOW + 61 * MINUTE);
      seat.sample("own", { usedPercent: 1 }, null);
      await seat.tick();
      expect(seat.continuations).toHaveLength(1);
      expect(seat.legatus()).toHaveLength(1);
      seat.turn("second", NOW + 61 * MINUTE + 1000, "answered");
      setSystemTime(NOW + 62 * MINUTE);
      await seat.tick();
      expect(seat.rig.sent).toHaveLength(1);
      seat.close();
      await restart(engine, root, NOW + 67 * MINUTE);
      seat = quotaSeat(engine, root, { restarted: true });
      expect(seat.telegram()).toHaveLength(formed ? 1 : 2);
      expect(seat.legatus()).toHaveLength(2);
      expect(seat.legatus()[1]!.text).toContain("resumed");
    } finally { seat.close(); }
  }));

  test("the tick reads provider refusals from the production quota source", () => {
    expect(defaultSeatTickSources().recoverQuota).toBe(recoverSeatQuotaFromTick);
  });
}
