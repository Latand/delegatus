import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CodexAppServerError } from "@/lib/accounts/codexAppServer";
import { AgentRegistry, MigrationRevisionError, type ConversationObservation } from "@/lib/agent/registry";
import { boardFor, mutateBoard, setBoardFileForTests } from "@/lib/board/store";
import { terminalizeStaleUndeliverableHeldDeliveries } from "@/lib/reaperRuntime";
import { enqueueStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";

import { advanceConversationMigration, drainHeldDeliveries, recoverConversationDeliveries } from "./manualSwitch";
import { emptyLaunchProfile, type MigrationEngine, type ProviderReceipt, type SuccessorProviderPort } from "./contracts";
import { CodexForkOutcomeUnknownError, SuccessorPendingError } from "./provider";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "./intentLiveness";
import { createMigrationDeliveryPort } from "./deliveryPort";
import { DeliveryProgressStore } from "@/lib/runtime/deliveryProgress";

const roots: string[] = [];

function registry(): AgentRegistry {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-migration-coordinator-"));
  roots.push(root);
  setBoardFileForTests(path.join(root, "board.json"));
  return new AgentRegistry(path.join(root, "registry.json"));
}

function commitCurrentSuccessor(
  store: AgentRegistry,
  conversationId: Parameters<AgentRegistry["conversation"]>[0],
  successor: Parameters<AgentRegistry["commitSuccessor"]>[1],
  revision: number,
): ReturnType<AgentRegistry["commitSuccessor"]> {
  let migration = store.conversation(conversationId)!.migration!;
  const receipt = migration.providerReceipt ?? {
    operationId: migration.operationId,
    nativeId: successor.id,
    path: successor.path,
    continuityPaths: [],
    historyHash: successor.historyHash ?? `history-${successor.id}`,
    host: successor.host ?? { kind: "codex-app-server", identity: successor.id, epoch: 1, verifiedAt: "2026-07-20T12:00:00.000Z" },
  };
  if (!migration.providerReceipt) {
    migration = store.transitionConversationMigration(conversationId, revision, ["verifying"], { providerReceipt: receipt }).migration!;
  }
  return store.commitSuccessor(conversationId, successor, revision, migration.operationId, receipt);
}

function observation(
  pathname: string,
  accountId: string | null,
  state: "idle" | "busy" | "terminal" | "unknown",
  role: "root" | "worker" = "worker",
  project = "repo",
): ConversationObservation {
  return {
    engine: "codex",
    path: pathname,
    accountId,
    launchProfile: emptyLaunchProfile({
      cwd: "/repo",
      model: "gpt-5.6-terra",
      effort: "high",
      fast: true,
      permissionMode: "never",
      title: `Title ${pathname}`,
      project,
      role,
      goal: { objective: "Ship", status: "active", tokensUsed: 12, timeUsedSeconds: 4 },
      plan: { steps: [{ text: "Implement", status: "in_progress" }], done: 0, total: 1, current: "Implement", updatedAt: "2026-07-10T12:00:00.000Z" },
    }),
    turn: { state, source: state === "terminal" ? "lifecycle" : "empty", terminalAt: state === "terminal" ? "2026-07-10T12:00:00.000Z" : null },
    observedAt: "2026-07-10T12:00:00.000Z",
  };
}

async function withInterruptedTailRead<T>(
  pathname: string,
  mode: "eio" | "short",
  run: () => Promise<T>,
): Promise<T> {
  const originalOpenSync = fs.openSync;
  const originalReadSync = fs.readSync;
  const originalCloseSync = fs.closeSync;
  const targetFds = new Set<number>();
  fs.openSync = ((target: fs.PathLike, ...args: unknown[]) => {
    const fd = Reflect.apply(originalOpenSync, fs, [target, ...args]) as number;
    if (path.resolve(String(target)) === pathname) targetFds.add(fd);
    return fd;
  }) as typeof fs.openSync;
  fs.readSync = ((fd: number, ...args: unknown[]) => {
    if (targetFds.has(fd) && typeof args[3] === "number" && args[3] > 0) {
      if (mode === "short") return 0;
      const error = new Error("provider fence tail EIO") as NodeJS.ErrnoException;
      error.code = "EIO";
      throw error;
    }
    return Reflect.apply(originalReadSync, fs, [fd, ...args]);
  }) as typeof fs.readSync;
  fs.closeSync = ((fd: number) => {
    targetFds.delete(fd);
    return originalCloseSync(fd);
  }) as typeof fs.closeSync;
  try {
    return await run();
  } finally {
    fs.openSync = originalOpenSync;
    fs.readSync = originalReadSync;
    fs.closeSync = originalCloseSync;
  }
}

function provider(
  paths: string[],
  counts = { create: 0, verify: 0 },
  continuityPaths: string[][] = [],
  virtualSource = true,
): SuccessorProviderPort {
  return {
    ...(virtualSource ? { virtualSource: true as const } : {}),
    async create(input) {
      counts.create += 1;
      const next = paths.shift() ?? `/successor-${counts.create}.jsonl`;
      const recordedPaths = continuityPaths.shift() ?? [];
      for (const pathname of recordedPaths) input.recordContinuityPath(pathname);
      return {
        operationId: input.operationId,
        nativeId: path.basename(next, ".jsonl"),
        path: next,
        continuityPaths: recordedPaths,
        historyHash: `hash-${counts.create}`,
        host: { kind: "codex-app-server", identity: `host-${counts.create}`, epoch: counts.create, verifiedAt: "2026-07-10T12:01:00.000Z" },
      };
    },
    async verify() { counts.verify += 1; },
  };
}

/** Bind responses to recipients, independently of discovery/UUID order. */
function mappedProvider(sources: string[], successors: string[], continuity: string[]): SuccessorProviderPort {
  return { virtualSource: true, async create(input) {
    const index = sources.indexOf(input.source.path);
    expect(index).toBeGreaterThanOrEqual(0);
    return provider([successors[index]!], { create: 0, verify: 0 }, [[continuity[index]!]]).create(input);
  }, async verify() {} };
}

afterEach(() => {
  setBoardFileForTests(null);
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("explicit conversation switches", () => {
  test("a saved automatic switch cannot take over an explicit choice after restart", () => {
    const store = registry();
    const row = store.ensureConversation("codex", "/sessions/saved-progress.jsonl", "source");
    const prior = store.requestConversationReseat(row.id, "old-target");
    const snapshot = store.snapshot();
    snapshot.migrationIntents[prior.migration!.intentId]!.origin = "auto";
    fs.writeFileSync(store.filename, JSON.stringify(snapshot));
    const reopened = new AgentRegistry(store.filename);
    const requested = reopened.requestConversationReseat(row.id, "chosen");
    expect(requested.generations).toEqual(prior.generations);
    expect(requested.migration?.targetId).toBe("chosen");
    expect(reopened.migrationIntent(prior.migration!.intentId)?.state).toBe("stopped");
    expect(reopened.migrationIntent(requested.migration!.intentId)?.origin).toBe("manual");
    reopened.close();
  });


  for (const engine of ["claude", "codex"] as const satisfies readonly MigrationEngine[]) {
    for (const sourceTitle of [null, engine === "claude" ? "Claude session" : "Codex session"] as const) {
      test(`${engine} successors freeze one semantic profile from a ${sourceTitle === null ? "null" : "generic"} source title`, async () => {
        const store = registry();
        const sourcePath = path.join(path.dirname(store.filename), `${engine}-${sourceTitle === null ? "null" : "generic"}-source.jsonl`);
        store.reconcileConversations([{
          ...observation(sourcePath, "account-a", "idle"),
          engine,
          launchProfile: emptyLaunchProfile({
            cwd: "/repo",
            title: sourceTitle,
            goal: { objective: "Ship identity continuity", status: "active", tokensUsed: null, timeUsedSeconds: null },
          }),
        }]);
        const conversation = store.conversationForPath(sourcePath)!;
        store.requestConversationReseat(conversation.id, "account-b");
        const expectedTitle = "migration successor · Ship identity continuity";
        const observedProfiles: Array<{ phase: string; title: string | null }> = [];
        const successorPath = path.join(path.dirname(store.filename), `${engine}-semantic-successor.jsonl`);
        const successorProvider: SuccessorProviderPort = {
          virtualSource: true,
          async create(input) {
            observedProfiles.push({ phase: "create", title: input.source.launchProfile.title });
            expect(store.conversation(conversation.id)?.migration?.successorLaunchProfile?.title).toBe(expectedTitle);
            store.reconcileConversations([{
              ...observation(sourcePath, "account-a", "idle"),
              engine,
              launchProfile: emptyLaunchProfile({
                cwd: "/repo",
                title: "A later semantic source title",
                goal: { objective: "Ship identity continuity", status: "active", tokensUsed: null, timeUsedSeconds: null },
              }),
            }]);
            return {
              operationId: input.operationId,
              nativeId: `${engine}-semantic-successor`,
              path: successorPath,
              continuityPaths: [],
              historyHash: `${engine}-semantic-history`,
              host: engine === "claude"
                ? { kind: "claude-stream", identity: `${engine}-semantic-successor`, epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" }
                : { kind: "codex-app-server", identity: `${engine}-semantic-successor`, epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
            };
          },
          async verify(_receipt, input) {
            observedProfiles.push({ phase: "verify", title: input.launchProfile.title });
          },
          async publishHost(_receipt, input) {
            observedProfiles.push({ phase: "publish", title: input.launchProfile.title });
          },
        };

        const committed = await advanceConversationMigration(conversation.id, store, successorProvider);

        expect(observedProfiles).toEqual([
          { phase: "create", title: expectedTitle },
          { phase: "verify", title: expectedTitle },
          { phase: "publish", title: expectedTitle },
        ]);
        expect(committed.generations.at(-1)?.launchProfile.title).toBe(expectedTitle);
      });
    }
  }

  for (const fence of [
    { name: "newly busy direct advance", phase: "requested", turn: "busy", route: "direct" },
    { name: "unknown direct retry", phase: "requested", turn: "unknown", route: "retry" },
    { name: "EIO fast reconciliation", phase: "preparing", turn: "terminal", route: "reconcile", interruption: "eio" },
    { name: "short-read restored advance", phase: "successor-starting", turn: "terminal", route: "direct", interruption: "short" },
  ] as const) {
    test(`provider creation fences a ${fence.name} at the current transcript identity`, async () => {
      const store = registry();
      const pathname = path.join(path.dirname(store.filename), `provider-fence-${fence.route}-${fence.phase}-${fence.turn}.jsonl`);
      const lifecycle = fence.turn === "busy"
        ? { type: "task_started" }
        : fence.turn === "terminal" ? { type: "task_complete" } : null;
      fs.writeFileSync(pathname, [
        JSON.stringify({ type: "session_meta", payload: { cwd: "/repo", model: "gpt-5.6-sol" } }),
        "x".repeat(150_000),
        ...(lifecycle ? [JSON.stringify({ type: "event_msg", timestamp: "2026-07-16T12:00:00.000Z", payload: lifecycle })] : []),
        "",
      ].join("\n"));
      store.reconcileConversations([observation(pathname, "a", "idle")]);
      store.commitMigrationIntent({
        engine: "codex",
        targetId: "b",
        origin: "manual",
        requestId: `provider-fence-${fence.route}-${fence.phase}-${fence.turn}`,
        expectedRevision: store.engineRouting("codex").revision,
        scope: "all",
      });
      let conversation = store.conversationForPath(pathname)!;
      if (fence.route === "retry") {
        conversation = store.transitionConversationMigration(
          conversation.id,
          conversation.migration!.revision,
          ["requested"],
          { phase: "failed-recoverable", error: "retryable provider failure", errorCode: "codex-fork-outcome-unknown" },
        );
        conversation = store.retryConversationMigration(conversation.id, conversation.migration!.revision);
      } else if (fence.phase === "preparing" || fence.phase === "successor-starting") {
        conversation = store.transitionConversationMigration(
          conversation.id,
          conversation.migration!.revision,
          ["requested"],
          { phase: "preparing" },
        );
        if (fence.phase === "successor-starting") {
          conversation = store.transitionConversationMigration(
            conversation.id,
            conversation.migration!.revision,
            ["preparing"],
            { phase: "successor-starting" },
          );
        }
      }
      const expected = {
        phase: conversation.migration!.phase,
        operationId: conversation.migration!.operationId,
        providerReceipt: conversation.migration!.providerReceipt,
      };
      const counts = { create: 0, verify: 0 };
      const successor = provider([`/provider-fence-${fence.route}-successor.jsonl`], counts);
      const advance = async () => {
        if (fence.route === "reconcile") {
          await recoverConversationDeliveries(successor, { async deliver() { return "delivered"; } }, store);
        } else {
          await advanceConversationMigration(conversation.id, store, successor);
        }
      };

      if (fence.interruption) await withInterruptedTailRead(pathname, fence.interruption, advance);
      else await advance();

      expect(counts.create).toBe(0);
      expect(store.conversation(conversation.id)?.migration).toMatchObject(expected);
    });
  }

  for (const restoredPhase of ["requested", "preparing", "successor-starting"] as const) {
    test(`a missing production transcript fences provider creation in ${restoredPhase}`, async () => {
      const store = registry();
      const pathname = path.join(path.dirname(store.filename), `missing-provider-source-${restoredPhase}.jsonl`);
      store.reconcileConversations([observation(pathname, "a", "terminal")]);
      store.commitMigrationIntent({
        engine: "codex",
        targetId: "b",
        origin: "manual",
        requestId: `missing-provider-source-${restoredPhase}`,
        expectedRevision: store.engineRouting("codex").revision,
        scope: "all",
      });
      let conversation = store.conversationForPath(pathname)!;
      if (restoredPhase === "preparing" || restoredPhase === "successor-starting") {
        conversation = store.transitionConversationMigration(
          conversation.id,
          conversation.migration!.revision,
          ["requested"],
          { phase: "preparing" },
        );
      }
      if (restoredPhase === "successor-starting") {
        conversation = store.transitionConversationMigration(
          conversation.id,
          conversation.migration!.revision,
          ["preparing"],
          { phase: "successor-starting" },
        );
      }
      const expectedOperationId = conversation.migration!.operationId;
      const counts = { create: 0, verify: 0 };
      const successor = provider([`/missing-provider-source-${restoredPhase}-successor.jsonl`], counts, [], false);

      await advanceConversationMigration(conversation.id, store, successor);

      expect(counts.create).toBe(0);
      expect(store.conversation(conversation.id)?.migration).toMatchObject({
        phase: restoredPhase,
        operationId: expectedOperationId,
        providerReceipt: null,
      });

      fs.writeFileSync(pathname, [
        JSON.stringify({ type: "session_meta", payload: { cwd: "/repo", model: "gpt-5.6-sol" } }),
        JSON.stringify({ type: "event_msg", timestamp: "2026-07-16T12:00:00.000Z", payload: { type: "task_complete" } }),
        "",
      ].join("\n"));
      await advanceConversationMigration(conversation.id, store, successor);
      await advanceConversationMigration(conversation.id, store, successor);

      expect(counts.create).toBe(1);
      expect(store.conversation(conversation.id)?.migration).toMatchObject({
        phase: "committed",
        operationId: expectedOperationId,
      });
    });
  }

  test("provider creation rechecks transcript identity after phase transitions", async () => {
    const store = registry();
    const pathname = path.join(path.dirname(store.filename), "provider-fence-transition-race.jsonl");
    const terminal = JSON.stringify({
      type: "event_msg",
      timestamp: "2026-07-16T12:00:00.000Z",
      payload: { type: "task_complete" },
    }).padEnd(256);
    const busy = JSON.stringify({
      type: "event_msg",
      timestamp: "2026-07-16T12:00:00.000Z",
      payload: { type: "task_started" },
    }).padEnd(256);
    expect(busy).toHaveLength(terminal.length);
    const transcript = (lifecycle: string) => [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/repo", model: "gpt-5.6-sol" } }),
      "x".repeat(150_000),
      lifecycle,
      "",
    ].join("\n");
    fs.writeFileSync(pathname, transcript(terminal));
    store.reconcileConversations([observation(pathname, "a", "terminal")]);
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "provider-fence-transition-race",
      expectedRevision: store.engineRouting("codex").revision,
      scope: "all",
    });
    const conversation = store.conversationForPath(pathname)!;
    const expected = {
      phase: conversation.migration!.phase,
      operationId: conversation.migration!.operationId,
      providerReceipt: conversation.migration!.providerReceipt,
    };
    const originalStat = fs.statSync(pathname);
    const originalTransition = store.transitionConversationMigration.bind(store);
    let identityChanged = false;
    store.transitionConversationMigration = ((...args: Parameters<AgentRegistry["transitionConversationMigration"]>) => {
      if (!identityChanged && args[2].includes("requested")) {
        identityChanged = true;
        fs.writeFileSync(pathname, transcript(busy));
        fs.utimesSync(pathname, originalStat.atime, new Date(originalStat.mtimeMs + 1_000));
        store.reconcileConversations([observation(pathname, "a", "busy")]);
      }
      return originalTransition(...args);
    }) as typeof store.transitionConversationMigration;
    const counts = { create: 0, verify: 0 };

    await advanceConversationMigration(
      conversation.id,
      store,
      provider(["/provider-fence-transition-race-successor.jsonl"], counts),
    );

    expect(identityChanged).toBe(true);
    expect(counts.create).toBe(0);
    expect(store.conversation(conversation.id)?.migration).toMatchObject(expected);
  });

  test("automatic balance preserves an opt-out until a later manual selection", () => {
    const store = registry();
    store.reconcileConversations([observation("/opted-out-turn.jsonl", "managed", "busy")]);
    const first = store.commitMigrationIntent({
      engine: "codex",
      targetId: "default",
      origin: "manual",
      requestId: "initial-manual-selection",
      expectedRevision: store.engineRouting("codex").revision,
      scope: "active",
    });
    store.setMigrationIntentState(first.id, "stopped", first.revision);

    expect(() => store.commitMigrationIntent({
      engine: "codex",
      targetId: "default",
      origin: "auto",
      requestId: "later-automatic-selection",
      expectedRevision: store.engineRouting("codex").revision,
      scope: "active",
    })).toThrow("Automatic account migration has retired");
    expect(store.conversationForPath("/opted-out-turn.jsonl")).toMatchObject({
      migration: { phase: "rolled-back" },
      migrationOptOut: { targetId: "default" },
    });

    store.commitMigrationIntent({
      engine: "codex",
      targetId: "default",
      origin: "manual",
      requestId: "later-manual-selection",
      expectedRevision: store.engineRouting("codex").revision,
      scope: "active",
    });
    expect(store.conversationForPath("/opted-out-turn.jsonl")).toMatchObject({
      migration: { targetId: "default", phase: "waiting-turn" },
      migrationOptOut: null,
    });
  });

  test("delivery placement and Stop invalidate readiness-sensitive previews", async () => {
    const store = registry();
    store.reconcileConversations([observation("/revision-history.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/revision-history.jsonl")!;
    const beforeDelivery = store.engineRouting("codex").revision;
    const queued = store.holdDelivery(conversation.id, "queued", "revision-delivery");
    expect(store.engineRouting("codex").revision).toBe(beforeDelivery + 1);
    const assignedRevision = store.engineRouting("codex").revision;
    store.beginDeliveryAttempt(queued.id, queued.generationId!);
    expect(store.engineRouting("codex").revision).toBe(assignedRevision + 1);
    const uncertainRevision = store.engineRouting("codex").revision;
    store.recordDeliveryOutcome(queued.id, "delivered");
    expect(store.engineRouting("codex").revision).toBe(uncertainRevision + 1);
    expect(() => store.commitMigrationIntent({
      engine: "codex", targetId: "b", origin: "manual", requestId: "revision-stale-delivery",
      expectedRevision: uncertainRevision, scope: "all",
    })).toThrow(MigrationRevisionError);
    const deliveredRevision = store.engineRouting("codex").revision;
    store.recordDeliveryOutcome(queued.id, "delivered");
    expect(store.engineRouting("codex").revision).toBe(deliveredRevision);
    const intent = store.commitMigrationIntent({
      engine: "codex", targetId: "b", origin: "manual", requestId: "revision-stop",
      expectedRevision: store.engineRouting("codex").revision, scope: "all",
    });
    const beforeStop = store.engineRouting("codex").revision;
    store.setMigrationIntentState(intent.id, "stopped", intent.revision);
    expect(store.engineRouting("codex").revision).toBe(beforeStop + 1);
  });

  test("card rollback invalidates an active-scope preview when readiness becomes deferred", () => {
    const store = registry();
    store.reconcileConversations([observation("/rollback-preview.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/rollback-preview.jsonl")!;
    const intent = store.commitMigrationIntent({
      engine: "codex", targetId: "b", origin: "manual", requestId: "rollback-preview",
      expectedRevision: store.engineRouting("codex").revision, scope: "all",
    });
    store.transitionConversationMigration(conversation.id, intent.revision, ["requested"], {
      phase: "failed-recoverable", error: "retry later",
    });
    const previewRevision = store.engineRouting("codex").revision;

    store.rollbackConversationMigration(conversation.id, intent.revision);

    expect(store.engineRouting("codex").revision).toBe(previewRevision + 1);
    expect(store.migrationScope("codex", "c")).toMatchObject({ idle: 0, deferred: 1 });
    expect(() => store.commitMigrationIntent({
      engine: "codex", targetId: "c", origin: "manual", requestId: "stale-rollback-preview",
      expectedRevision: previewRevision, scope: "active",
    })).toThrow(MigrationRevisionError);
    const settledRevision = store.engineRouting("codex").revision;
    store.rollbackConversationMigration(conversation.id, intent.revision);
    expect(store.engineRouting("codex").revision).toBe(settledRevision);
  });

  test("an in-progress successor receipt remains pending for observer settlement", async () => {
    const store = registry();
    store.reconcileConversations([observation("/pending-source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/pending-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "pending-successor-receipt",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create() { throw new SuccessorPendingError(); },
      async verify() {},
    };

    const pending = await advanceConversationMigration(conversation.id, store, provider);

    expect(pending.migration).toMatchObject({ phase: "successor-starting", error: null, errorCode: null });
  });

  test("resume settlement between migration read and fence migrates the resumed generation", async () => {
    const store = registry();
    const sourceId = "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326";
    const resumedId = "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1327";
    const sourcePath = `/sessions/rollout-${sourceId}.jsonl`;
    const resumedPath = `/sessions/rollout-${resumedId}.jsonl`;
    store.reconcileConversations([observation(sourcePath, "a", "idle")]);
    const conversation = store.conversationForPath(sourcePath)!;
    const resume = store.beginSpawnRequest({
      engine: "codex",
      cwd: "/repo",
      accountId: "a",
      conversationId: conversation.id,
      purpose: "resume-successor",
      launchProfile: emptyLaunchProfile({ cwd: "/repo", title: "Resumed source" }),
    });
    if (resume.kind !== "created") throw new Error("expected resume create");
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "resume-during-migration-read",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const originalTransition = store.transitionConversationMigration.bind(store);
    let resumedDuringTransition = false;
    store.transitionConversationMigration = ((...args: Parameters<AgentRegistry["transitionConversationMigration"]>) => {
      if (!resumedDuringTransition && args[2].includes("requested")) {
        resumedDuringTransition = true;
        expect(store.settleSpawn(resume.receipt.launchId, {
          key: { engine: "codex", sessionId: resumedId },
          artifactPath: resumedPath,
          cwd: "/repo",
          accountId: "a",
          status: "unhosted",
          host: null,
          claimEpoch: 0,
          claimOwner: null,
          pendingAction: null,
        }).kind).toBe("settled");
      }
      return originalTransition(...args);
    }) as typeof store.transitionConversationMigration;
    const copiedSourcePaths: string[] = [];
    const successorProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        copiedSourcePaths.push(input.source.path);
        return {
          operationId: input.operationId,
          nativeId: "resume-race-successor",
          path: "/sessions/resume-race-successor.jsonl",
          continuityPaths: [],
          historyHash: "resumed-history",
          host: { kind: "codex-app-server", identity: "resume-race", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
        };
      },
      async verify() {},
    };

    const committed = await advanceConversationMigration(conversation.id, store, successorProvider);

    expect(resumedDuringTransition).toBe(true);
    expect(copiedSourcePaths).toEqual([resumedPath]);
    expect(committed.migration).toMatchObject({ phase: "committed", sourceGenerationId: resumedId });
    expect(committed.generations.map((generation) => generation.path)).toEqual([
      sourcePath,
      resumedPath,
      "/sessions/resume-race-successor.jsonl",
    ]);
    expect(committed.generations.at(-2)?.archivedAt).not.toBeNull();
  });

  test("concurrent same-operation advances commit one matching provider receipt", async () => {
    const store = registry();
    store.reconcileConversations([observation("/concurrent-source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/concurrent-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "concurrent-provider-receipt",
      expectedRevision: store.engineRouting("codex").revision,
    });
    let current = store.conversation(conversation.id)!;
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["requested"], { phase: "preparing" });
    store.transitionConversationMigration(current.id, current.migration!.revision, ["preparing"], { phase: "successor-starting" });
    let arrivals = 0;
    let release!: () => void;
    const bothCreating = new Promise<void>((resolve) => { release = resolve; });
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        arrivals += 1;
        const arrival = arrivals;
        if (arrivals === 2) release();
        await bothCreating;
        return {
          operationId: input.operationId,
          nativeId: "concurrent-successor",
          path: "/concurrent-successor.jsonl",
          continuityPaths: [],
          historyHash: "same-history",
          host: { kind: "codex-app-server", identity: "concurrent-successor", epoch: 1, verifiedAt: `2026-07-10T12:01:0${arrival}.000Z` },
        };
      },
      async verify() {},
    };

    await Promise.all([
      advanceConversationMigration(conversation.id, store, provider),
      advanceConversationMigration(conversation.id, store, provider),
    ]);

    const committed = store.conversation(conversation.id)!;
    expect(committed.migration).toMatchObject({ phase: "committed" });
    expect(committed.generations.map((generation) => generation.path)).toEqual([
      "/concurrent-source.jsonl",
      "/concurrent-successor.jsonl",
    ]);
  });

  test("concurrent Claude successors clean the losing host after one receipt commits", async () => {
    const store = registry();
    store.reconcileConversations([{ ...observation("/claude-source.jsonl", "a", "idle"), engine: "claude" }]);
    const conversation = store.conversationForPath("/claude-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "claude",
      targetId: "b",
      origin: "manual",
      requestId: "concurrent-claude-hosts",
      expectedRevision: store.engineRouting("claude").revision,
    });
    let current = store.conversation(conversation.id)!;
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["requested"], { phase: "preparing" });
    store.transitionConversationMigration(current.id, current.migration!.revision, ["preparing"], { phase: "successor-starting" });
    let calls = 0;
    let releaseSecond!: () => void;
    const secondMayReturn = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const cleaned: string[] = [];
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        calls += 1;
        const call = calls;
        if (call === 2) await secondMayReturn;
        return {
          operationId: input.operationId,
          nativeId: "same-claude-successor",
          path: "/same-claude-successor.jsonl",
          continuityPaths: [],
          historyHash: "same-history",
          host: { kind: "claude-stream", identity: call === 1 ? "%1:101" : "%2:202", epoch: 1, verifiedAt: `2026-07-10T12:01:0${call}.000Z` },
        };
      },
      async verify(receipt) {
        if (receipt.host.identity === "%1:101") setTimeout(releaseSecond, 0);
      },
      async cleanup(receipt) { cleaned.push(receipt.host.identity); },
    };

    await Promise.all([
      advanceConversationMigration(conversation.id, store, provider),
      advanceConversationMigration(conversation.id, store, provider),
    ]);

    expect(store.conversation(conversation.id)).toMatchObject({
      migration: { phase: "committed", providerReceipt: { host: { identity: "%1:101" } } },
      generations: [{ path: "/claude-source.jsonl" }, { path: "/same-claude-successor.jsonl", host: { identity: "%1:101" } }],
    });
    expect(cleaned).toEqual(["%2:202"]);
  });

  test("a Codex source fork resolves to the committed target without another manual root", async () => {
    const project = "issue-86-codex-source-fork";
    const sourcePath = "/codex-predecessor.jsonl";
    const sourceForkPath = "/source-account/fork.jsonl";
    const targetPath = "/target-account/fork.jsonl";
    const store = registry();
    store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath(sourcePath)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "codex-two-path-successor",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const closed = mutateBoard(project, boardFor(project).revision, [{ kind: "close", path: sourcePath }]);
    expect(closed.ok).toBeTrue();

    await advanceConversationMigration(
      conversation.id,
      store,
      provider([targetPath], { create: 0, verify: 0 }, [[sourceForkPath]]),
    );
    const committed = boardFor(project);
    const afterScan = mutateBoard(project, committed.revision, [{
      kind: "reconcile-roots",
      roots: [sourceForkPath, targetPath],
      removeManual: [],
    }]);

    expect(afterScan.ok).toBeTrue();
    expect(afterScan.board.pathAliases).toEqual({
      [sourcePath]: targetPath,
      [sourceForkPath]: targetPath,
    });
    expect(afterScan.board.prefs.hidden).toEqual([sourcePath, targetPath]);
    expect(afterScan.board.prefs.manual).toEqual([]);
  });

  test("retry preserves every provider fork until the successor commits", async () => {
    const project = "issue-86-failed-fork-retry";
    const sourcePath = "/retry-predecessor.jsonl";
    const firstForkPath = "/source-account/failed-fork.jsonl";
    const secondForkPath = "/source-account/retry-fork.jsonl";
    const targetPath = "/target-account/retry-fork.jsonl";
    const store = registry();
    store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath(sourcePath)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "failed-fork-retry",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const failingProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        input.recordContinuityPath(firstForkPath);
        throw new Error("target account unavailable");
      },
      async verify() {},
    };

    const failed = await advanceConversationMigration(conversation.id, store, failingProvider);
    expect(failed.migration?.phase).toBe("failed-recoverable");
    expect(failed.continuityPaths).toEqual([firstForkPath]);
    const provisional = mutateBoard(project, boardFor(project).revision, [
      { kind: "restore", path: firstForkPath, placement: "manual" },
    ]);
    expect(provisional.ok).toBeTrue();

    const restarted = new AgentRegistry(store.filename);
    restarted.reconcileConversations([observation(firstForkPath, "a", "idle", "worker", project)]);
    expect(Object.values(restarted.snapshot().conversations)).toHaveLength(1);
    expect(restarted.conversationForPath(firstForkPath)?.id).toBe(conversation.id);
    restarted.retryConversationMigration(conversation.id, failed.migration!.revision);
    const committed = await advanceConversationMigration(
      conversation.id,
      restarted,
      provider([targetPath], { create: 0, verify: 0 }, [[secondForkPath]]),
    );

    expect(committed.migration).toMatchObject({ phase: "committed" });
    expect(committed.continuityPaths).toEqual([firstForkPath, secondForkPath]);
    expect(boardFor(project).pathAliases).toEqual({
      [sourcePath]: targetPath,
      [firstForkPath]: targetPath,
      [secondForkPath]: targetPath,
    });
    expect(boardFor(project).prefs.manual).toEqual([]);
  });

  test("a committed successor keeps its predecessor hidden through root reconciliation", async () => {
    const project = "issue-86-hidden-successor";
    const sourcePath = "/hidden-predecessor.jsonl";
    const successorPath = "/hidden-successor.jsonl";
    const store = registry();
    store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath(sourcePath)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "hidden-board-successor",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const closed = mutateBoard(project, boardFor(project).revision, [{ kind: "close", path: sourcePath }]);
    expect(closed.ok).toBeTrue();

    await advanceConversationMigration(conversation.id, store, provider([successorPath]));
    const afterCommit = boardFor(project);
    const reconciled = mutateBoard(project, afterCommit.revision, [{
      kind: "reconcile-roots",
      roots: [successorPath],
      removeManual: [],
    }]);

    expect(reconciled.ok).toBeTrue();
    expect(reconciled.board.pathAliases).toEqual({ [sourcePath]: successorPath });
    expect(reconciled.board.prefs.hidden).toEqual([sourcePath, successorPath]);
    expect(reconciled.board.prefs.manual).toEqual([]);
  });

  test("reconciliation repairs board continuity for an already committed successor", async () => {
    const project = "issue-86-committed-repair";
    const sourcePath = "/repair-predecessor.jsonl";
    const successorPath = "/repair-successor.jsonl";
    const store = registry();
    store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath(sourcePath)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "repair-committed-board",
      expectedRevision: store.engineRouting("codex").revision,
    });
    let current = store.conversation(conversation.id)!;
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["requested"], { phase: "preparing" });
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["preparing"], { phase: "successor-starting" });
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["successor-starting"], { phase: "verifying" });
    const old = store.holdDelivery(current.id, "fixture payload", "repair-client");
    commitCurrentSuccessor(store, current.id, { id: "repair-successor", path: successorPath, accountId: "b" }, current.migration!.revision);
    const closed = mutateBoard(project, boardFor(project).revision, [{ kind: "close", path: sourcePath }]);
    expect(closed.ok).toBeTrue();

    const restarted = new AgentRegistry(store.filename);
    const delivered: string[] = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver(input) {
        delivered.push(input.clientMessageId);
        return "delivered";
      },
    }, restarted);
    const repaired = boardFor(project);
    const reconciled = mutateBoard(project, repaired.revision, [{
      kind: "reconcile-roots",
      roots: [successorPath],
      removeManual: [],
    }]);

    expect(reconciled.ok).toBeTrue();
    expect(reconciled.board.pathAliases).toEqual({ [sourcePath]: successorPath });
    expect(reconciled.board.prefs.hidden).toEqual([sourcePath, successorPath]);
    expect(reconciled.board.prefs.manual).toEqual([]);
    expect(delivered).toEqual(["repair-client"]);
    expect(restarted.snapshot().heldDeliveries[old.id]).toMatchObject({
      state: "delivered",
      attempts: 1,
      error: null,
    });
  });

  test("restart repair preserves placement after an interleaved client remap", async () => {
    const project = "issue-86-partial-board-convergence";
    const sourcePath = "/partial-source.jsonl";
    const forkPath = "/partial-source-fork.jsonl";
    const targetPath = "/partial-target.jsonl";
    const store = registry();
    store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath(sourcePath)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "partial-board-convergence",
      expectedRevision: store.engineRouting("codex").revision,
    });
    let current = store.conversation(conversation.id)!;
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["requested"], { phase: "preparing" });
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["preparing"], { phase: "successor-starting" });
    store.recordConversationContinuityPath(current.id, forkPath);
    const receipt: ProviderReceipt = {
      operationId: current.migration!.operationId,
      nativeId: "partial-target",
      path: targetPath,
      continuityPaths: [forkPath],
      historyHash: "partial-history",
      host: { kind: "codex-app-server", identity: "partial-target", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
    };
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["successor-starting"], { phase: "verifying", providerReceipt: receipt });
    commitCurrentSuccessor(store, current.id, { id: receipt.nativeId, path: targetPath, accountId: "b" }, current.migration!.revision);
    const arranged = mutateBoard(project, boardFor(project).revision, [
      { kind: "restore", path: sourcePath, placement: "manual" },
      { kind: "remap-paths", pairs: [{ from: sourcePath, to: targetPath }] },
    ]);
    expect(arranged.ok).toBeTrue();
    expect(arranged.board.prefs.manual).toEqual([targetPath]);

    const restarted = new AgentRegistry(store.filename);
    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, restarted);

    expect(boardFor(project)).toMatchObject({
      pathAliases: { [sourcePath]: targetPath, [forkPath]: targetPath },
      prefs: { manual: [targetPath] },
    });
  });

  test("committed successors replace provisional manual roots with predecessor placement", async () => {
    const project = "issue-86-placement";
    const sources = ["/manual-source.jsonl", "/expanded-source.jsonl", "/auto-source.jsonl"];
    const successors = ["/manual-next.jsonl", "/expanded-next.jsonl", "/auto-next.jsonl"];
    const continuityPaths = ["/manual-fork.jsonl", "/expanded-fork.jsonl", "/auto-fork.jsonl"];
    const store = registry();
    store.reconcileConversations(sources.map((pathname) => observation(pathname, "a", "idle", "worker", project)));
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "preserve-board-placement",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const arranged = mutateBoard(project, boardFor(project).revision, [
      { kind: "restore", path: sources[0]!, placement: "manual" },
      { kind: "restore", path: sources[1]!, placement: "expanded" },
      ...successors.map((pathname) => ({ kind: "restore" as const, path: pathname, placement: "manual" as const })),
      ...continuityPaths.map((pathname) => ({ kind: "restore" as const, path: pathname, placement: "manual" as const })),
    ]);
    expect(arranged.ok).toBeTrue();

    await recoverConversationDeliveries(
      mappedProvider(sources, successors, continuityPaths),
      { async deliver() { return "delivered"; } },
      store,
    );

    const board = boardFor(project);
    expect(board.pathAliases).toEqual(Object.fromEntries([
      ...sources.map((source, index) => [source, successors[index]!] as const),
      ...continuityPaths.map((source, index) => [source, successors[index]!] as const),
    ]));
    expect(board.prefs.manual).toEqual([successors[0]]);
    expect(board.prefs.expanded).toEqual([successors[1]]);
    expect(board.prefs.hidden).toEqual([]);
    expect([...board.prefs.manual, ...board.prefs.expanded, ...board.prefs.hidden]).not.toContain(successors[2]);
    const converged = mutateBoard(project, board.revision, [{
      kind: "reconcile-roots",
      roots: successors,
      removeManual: [],
    }]);
    expect(converged.ok).toBeTrue();
    expect(converged.board.prefs.manual).toEqual([successors[0]]);
    expect(converged.board.prefs.expanded).toEqual([successors[1]]);
    expect([...converged.board.prefs.manual, ...converged.board.prefs.expanded, ...converged.board.prefs.hidden]).not.toContain(successors[2]);
  });

  test("repeat migration carries manual placement across historical continuity aliases", async () => {
    const project = "issue-86-repeat-placement";
    const store = registry();
    store.reconcileConversations([observation("/a.jsonl", "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath("/a.jsonl")!;
    let arranged = mutateBoard(project, boardFor(project).revision, [
      { kind: "restore", path: "/a.jsonl", placement: "manual" },
    ]);
    expect(arranged.ok).toBeTrue();
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "repeat-placement-b",
      expectedRevision: store.engineRouting("codex").revision,
    });
    await advanceConversationMigration(
      conversation.id,
      store,
      provider(["/b.jsonl"], { create: 0, verify: 0 }, [["/fork-b.jsonl"]]),
    );
    expect(boardFor(project).prefs.manual).toEqual(["/b.jsonl"]);

    store.commitMigrationIntent({
      engine: "codex",
      targetId: "c",
      origin: "manual",
      requestId: "repeat-placement-c",
      expectedRevision: store.engineRouting("codex").revision,
    });
    arranged = mutateBoard(project, boardFor(project).revision, [
      { kind: "restore", path: "/fork-c.jsonl", placement: "manual" },
      { kind: "restore", path: "/c.jsonl", placement: "manual" },
    ]);
    expect(arranged.ok).toBeTrue();
    await advanceConversationMigration(
      conversation.id,
      store,
      provider(["/c.jsonl"], { create: 0, verify: 0 }, [["/fork-c.jsonl"]]),
    );

    expect(boardFor(project)).toMatchObject({
      pathAliases: {
        "/a.jsonl": "/c.jsonl",
        "/b.jsonl": "/c.jsonl",
        "/fork-b.jsonl": "/c.jsonl",
        "/fork-c.jsonl": "/c.jsonl",
      },
      prefs: { manual: ["/c.jsonl"] },
    });
  });

  test("a 51-conversation drain keeps a two-card board from growing", async () => {
    const project = "issue-86-mass-drain";
    const sources = Array.from({ length: 51 }, (_, index) => `/drain-source-${index}.jsonl`);
    const forks = Array.from({ length: 51 }, (_, index) => `/source-account/drain-fork-${index}.jsonl`);
    const successors = Array.from({ length: 51 }, (_, index) => `/drain-successor-${index}.jsonl`);
    const visible = ["/visible-one.jsonl", "/visible-two.jsonl"];
    const store = registry();
    store.reconcileConversations(sources.map((pathname) => observation(pathname, "a", "idle", "worker", project)));
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "mass-drain-board-continuity",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const arranged = mutateBoard(project, boardFor(project).revision, [
      ...visible.map((pathname) => ({ kind: "restore" as const, path: pathname, placement: "manual" as const })),
      ...forks.map((pathname) => ({ kind: "restore" as const, path: pathname, placement: "manual" as const })),
      ...successors.map((pathname) => ({ kind: "restore" as const, path: pathname, placement: "manual" as const })),
      ...sources.map((pathname) => ({ kind: "close" as const, path: pathname })),
    ]);
    expect(arranged.ok).toBeTrue();
    expect(arranged.board.prefs.manual).toHaveLength(104);

    await recoverConversationDeliveries(
      mappedProvider(sources, successors, forks),
      { async deliver() { return "delivered"; } },
      store,
    );
    const committed = boardFor(project);
    expect(committed.revision).toBe(arranged.board.revision + 1);
    const afterScan = mutateBoard(project, committed.revision, [{
      kind: "reconcile-roots",
      roots: [...visible, ...forks, ...successors],
      removeManual: [],
    }]);

    expect(afterScan.ok).toBeTrue();
    expect(afterScan.board.prefs.manual).toEqual(visible);
    // Archive retains every concrete generation even after its alias advances.
    expect(new Set(afterScan.board.prefs.hidden)).toEqual(new Set([...sources, ...successors]));
    expect(Object.keys(afterScan.board.pathAliases ?? {})).toHaveLength(102);
    expect(Object.values(store.snapshot().conversations).every((conversation) => conversation.migration?.boardProject === project)).toBeTrue();
  });

  test("board repair failures keep delivery and intent reconciliation live", async () => {
    const project = "issue-86-board-retry";
    const store = registry();
    store.reconcileConversations([observation("/repair-source.jsonl", "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath("/repair-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "board-retry",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const old = store.holdDelivery(conversation.id, "fixture payload", "board-retry-delivery");
    const delivered: string[] = [];

    await recoverConversationDeliveries(
      provider(["/repair-target.jsonl"]),
      { async deliver(input) { delivered.push(input.clientMessageId); return "delivered"; } },
      store,
      { remapBoardPaths() { throw new Error("board unavailable"); } },
    );

    /* #1709: the held input was never attempted, so the commit carries it and the same pass delivers it. */
    expect(delivered).toEqual(["board-retry-delivery"]);
    expect(store.snapshot().heldDeliveries[old.id]).toMatchObject({ state: "delivered", attempts: 1 });
    expect(store.snapshot().migrationIntents[store.conversation(conversation.id)!.migration!.intentId]?.state).toBe("complete");
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBeNull();

    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBe(project);
    expect(boardFor(project).pathAliases).toEqual({ "/repair-source.jsonl": "/repair-target.jsonl" });
  });

  test("board repair remains pending when storage omits requested aliases", async () => {
    const project = "issue-86-board-verification";
    const store = registry();
    store.reconcileConversations([observation("/verify-source.jsonl", "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath("/verify-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "board-verification",
      expectedRevision: store.engineRouting("codex").revision,
    });

    await advanceConversationMigration(
      conversation.id,
      store,
      provider(["/verify-target.jsonl"]),
      { remapBoardPaths: () => boardFor(project) },
    );

    expect(store.conversation(conversation.id)?.migration?.boardProject).toBeNull();
    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBe(project);
  });

  test("a later migration repairs placement stranded by an earlier board outage", async () => {
    const project = "issue-86-deferred-chain";
    const store = registry();
    store.reconcileConversations([observation("/a.jsonl", "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath("/a.jsonl")!;
    const closed = mutateBoard(project, boardFor(project).revision, [{ kind: "close", path: "/a.jsonl" }]);
    expect(closed.ok).toBeTrue();
    const firstIntent = store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "deferred-chain-b",
      expectedRevision: store.engineRouting("codex").revision,
    });
    await advanceConversationMigration(
      conversation.id,
      store,
      provider(["/b.jsonl"]),
      { remapBoardPaths() { throw new Error("board unavailable"); } },
    );
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBeNull();
    store.setMigrationIntentState(firstIntent.id, "complete");
    store.reconcileConversations([observation("/b.jsonl", "b", "idle", "worker", project)]);
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "c",
      origin: "manual",
      requestId: "deferred-chain-c",
      expectedRevision: store.engineRouting("codex").revision,
    });

    await advanceConversationMigration(conversation.id, store, provider(["/c.jsonl"]));

    expect(boardFor(project)).toMatchObject({
      pathAliases: { "/a.jsonl": "/c.jsonl", "/b.jsonl": "/c.jsonl" },
      prefs: { hidden: ["/a.jsonl", "/c.jsonl"], manual: [] },
    });
  });

  test("board repair follows a successor into its current catalog project", async () => {
    const store = registry();
    store.reconcileConversations([observation("/group-source.jsonl", "a", "idle", "worker", "stale-project")]);
    const conversation = store.conversationForPath("/group-source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "group-repair", expectedRevision: store.engineRouting("codex").revision });
    let current = store.conversation(conversation.id)!;
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["requested"], { phase: "preparing" });
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["preparing"], { phase: "successor-starting" });
    current = store.transitionConversationMigration(current.id, current.migration!.revision, ["successor-starting"], { phase: "verifying" });
    commitCurrentSuccessor(store, current.id, { id: "group-target", path: "/group-target.jsonl", accountId: "b" }, current.migration!.revision);
    store.reconcileConversations([observation("/group-target.jsonl", "b", "idle", "worker", "canonical-project")]);

    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);

    expect(boardFor("canonical-project").pathAliases).toEqual({ "/group-source.jsonl": "/group-target.jsonl" });
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBe("canonical-project");
  });

  test("first restart repair transfers predecessor placement into the corrected project", async () => {
    for (const placement of ["hidden", "manual", "expanded"] as const) {
      const store = registry();
      const sourcePath = `/restart-${placement}-source.jsonl`;
      const targetPath = `/restart-${placement}-target.jsonl`;
      const oldProject = `restart-${placement}-old`;
      const newProject = `restart-${placement}-new`;
      store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", oldProject)]);
      const conversation = store.conversationForPath(sourcePath)!;
      const arranged = mutateBoard(oldProject, boardFor(oldProject).revision, [placement === "hidden"
        ? { kind: "close", path: sourcePath }
        : { kind: "restore", path: sourcePath, placement }]);
      expect(arranged.ok).toBeTrue();
      store.commitMigrationIntent({
        engine: "codex",
        targetId: "b",
        origin: "manual",
        requestId: `restart-${placement}`,
        expectedRevision: store.engineRouting("codex").revision,
      });
      let current = store.conversation(conversation.id)!;
      current = store.transitionConversationMigration(current.id, current.migration!.revision, ["requested"], { phase: "preparing" });
      current = store.transitionConversationMigration(current.id, current.migration!.revision, ["preparing"], { phase: "successor-starting" });
      current = store.transitionConversationMigration(current.id, current.migration!.revision, ["successor-starting"], { phase: "verifying" });
      commitCurrentSuccessor(store, current.id, { id: `restart-${placement}-target`, path: targetPath, accountId: "b" }, current.migration!.revision);
      store.reconcileConversations([
        observation(sourcePath, "a", "idle", "worker", newProject),
        observation(targetPath, "b", "idle", "worker", newProject),
      ]);

      await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);

      expect(boardFor(oldProject).prefs[placement]).toEqual([]);
      expect(boardFor(newProject).prefs[placement]).toEqual(placement === "hidden" ? [sourcePath, targetPath] : [targetPath]);
    }
  });

  test("project correction removes provisional continuity cards after a board outage", async () => {
    const store = registry();
    const sourcePath = "/outage-project-source.jsonl";
    const forkPath = "/outage-project-fork.jsonl";
    const targetPath = "/outage-project-target.jsonl";
    store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", "outage-old-project")]);
    const conversation = store.conversationForPath(sourcePath)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "outage-project-correction",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const provisional = mutateBoard("outage-old-project", boardFor("outage-old-project").revision, [
      { kind: "restore", path: forkPath, placement: "manual" },
    ]);
    expect(provisional.ok).toBeTrue();
    await advanceConversationMigration(
      conversation.id,
      store,
      provider([targetPath], { create: 0, verify: 0 }, [[forkPath]]),
      { remapBoardPaths() { throw new Error("board unavailable"); } },
    );
    store.reconcileConversations([
      observation(targetPath, "b", "idle", "worker", "outage-new-project"),
    ]);

    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);

    expect(boardFor("outage-old-project").prefs.manual).toEqual([]);
    expect(boardFor("outage-new-project")).toMatchObject({
      pathAliases: { [sourcePath]: targetPath, [forkPath]: targetPath },
      prefs: { manual: [], hidden: [], expanded: [] },
    });
  });

  test("project correction transfers previously repaired placement", async () => {
    const store = registry();
    store.reconcileConversations([observation("/project-source.jsonl", "a", "idle", "worker", "stale-project")]);
    const conversation = store.conversationForPath("/project-source.jsonl")!;
    const closed = mutateBoard("stale-project", boardFor("stale-project").revision, [
      { kind: "close", path: "/project-source.jsonl" },
    ]);
    expect(closed.ok).toBeTrue();
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "project-correction",
      expectedRevision: store.engineRouting("codex").revision,
    });
    await advanceConversationMigration(conversation.id, store, provider(["/project-target.jsonl"]));
    expect(boardFor("stale-project").prefs.hidden).toEqual(["/project-source.jsonl", "/project-target.jsonl"]);
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBe("stale-project");
    store.reconcileConversations([
      observation("/stays-in-source.jsonl", "a", "idle", "worker", "stale-project"),
    ]);
    const kept = mutateBoard("stale-project", boardFor("stale-project").revision, [
      { kind: "close", path: "/stays-in-source.jsonl" },
    ]);
    expect(kept.ok).toBeTrue();
    store.reconcileConversations([
      observation("/project-target.jsonl", "b", "idle", "worker", "canonical-project"),
    ]);

    await recoverConversationDeliveries(
      provider([]),
      { async deliver() { return "delivered"; } },
      store,
      { remapBoardPaths() { throw new Error("alias storage unavailable"); } },
    );
    expect(boardFor("canonical-project").prefs.hidden).toEqual(["/project-source.jsonl", "/project-target.jsonl"]);
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBe("stale-project");
    store.reconcileConversations([
      observation("/project-target.jsonl", "b", "idle", "worker", "final-project"),
    ]);

    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);

    expect(boardFor("stale-project").prefs.hidden).toEqual(["/stays-in-source.jsonl"]);
    expect(boardFor("canonical-project").prefs.hidden).toEqual([]);
    expect(boardFor("final-project")).toMatchObject({
      pathAliases: { "/project-source.jsonl": "/project-target.jsonl" },
      prefs: { hidden: ["/project-source.jsonl", "/project-target.jsonl"], manual: [] },
    });
    expect(store.conversation(conversation.id)?.migration?.boardProject).toBe("final-project");
  });

  test("repeat migration carries prior project placement into the regrouped board", async () => {
    for (const placement of ["hidden", "manual", "expanded"] as const) {
      const store = registry();
      const sourcePath = `/${placement}-a.jsonl`;
      const middlePath = `/${placement}-b.jsonl`;
      const targetPath = `/${placement}-c.jsonl`;
      const oldProject = `${placement}-old-project`;
      const newProject = `${placement}-new-project`;
      store.reconcileConversations([observation(sourcePath, "a", "idle", "worker", oldProject)]);
      const conversation = store.conversationForPath(sourcePath)!;
      const arranged = mutateBoard(oldProject, boardFor(oldProject).revision, [placement === "hidden"
        ? { kind: "close", path: sourcePath }
        : { kind: "restore", path: sourcePath, placement }]);
      expect(arranged.ok).toBeTrue();
      const firstIntent = store.commitMigrationIntent({
        engine: "codex",
        targetId: "b",
        origin: "manual",
        requestId: `${placement}-to-b`,
        expectedRevision: store.engineRouting("codex").revision,
      });
      await advanceConversationMigration(conversation.id, store, provider([middlePath]));
      store.setMigrationIntentState(firstIntent.id, "complete");
      store.reconcileConversations([observation(middlePath, "b", "idle", "worker", newProject)]);
      store.commitMigrationIntent({
        engine: "codex",
        targetId: "c",
        origin: "manual",
        requestId: `${placement}-to-c`,
        expectedRevision: store.engineRouting("codex").revision,
      });

      await advanceConversationMigration(conversation.id, store, provider([targetPath]));

      expect(boardFor(oldProject).prefs[placement]).toEqual([]);
      expect(boardFor(newProject).prefs[placement]).toEqual(placement === "hidden" ? [sourcePath, middlePath, targetPath] : [targetPath]);
    }
  });

  test("reconciliation rolls back an unowned annotation persisted by an older build", async () => {
    const store = registry();
    store.reconcileConversations([observation("/legacy-scanner-artifact.log", null, "busy")]);
    const conversation = store.conversationForPath("/legacy-scanner-artifact.log")!;
    const intent = store.upsertMigrationIntent("codex", "default", "manual", "legacy-unowned");
    store.setConversationMigration(conversation.id, {
      intentId: intent.id,
      phase: "waiting-turn",
      targetId: "default",
      revision: intent.revision,
      sourceGenerationId: conversation.generations[0]!.id,
      operationId: "legacy-unowned-operation",
      error: null,
      errorCode: null,
      providerReceipt: null,
      updatedAt: "2026-07-10T12:00:00.000Z",
    });
    const calls = { create: 0, verify: 0 };

    await recoverConversationDeliveries(provider([], calls), { async deliver() { return "delivered"; } }, store);

    expect(calls).toEqual({ create: 0, verify: 0 });
    expect(store.conversation(conversation.id)?.migration?.phase).toBe("rolled-back");
    expect(store.snapshot().migrationIntents[intent.id]?.state).toBe("complete");
  });

  test("commits routing, intent, and every conversation scope including roots atomically", () => {
    const store = registry();
    store.reconcileConversations([
      observation("/idle.jsonl", "a", "idle"),
      observation("/busy.jsonl", "a", "busy"),
      observation("/root.jsonl", "a", "idle", "root"),
    ]);
    const previewRevision = store.engineRouting("codex").revision;
    const intent = store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "request-1", expectedRevision: previewRevision });
    const snapshot = store.snapshot();
    expect(snapshot.engineRouting.codex.activeAccountId).toBe("b");
    expect(Object.values(snapshot.conversations).find((item) => item.generations[0]?.path === "/idle.jsonl")?.migration?.phase).toBe("requested");
    expect(Object.values(snapshot.conversations).find((item) => item.generations[0]?.path === "/busy.jsonl")?.migration?.phase).toBe("waiting-turn");
    expect(Object.values(snapshot.conversations).find((item) => item.generations[0]?.path === "/root.jsonl")?.migration?.phase).toBe("requested");
    expect(store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "request-1", expectedRevision: previewRevision }).id).toBe(intent.id);
    expect(() => store.commitMigrationIntent({ engine: "codex", targetId: "a", origin: "manual", requestId: "request-2", expectedRevision: previewRevision }))
      .toThrow(MigrationRevisionError);
  });

  test("returning to the source before commit cancels old held input after restart", async () => {
    const store = registry();
    store.reconcileConversations([observation("/return-source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/return-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "leave-source",
      expectedRevision: store.engineRouting("codex").revision,
    });
    store.holdDelivery(conversation.id, "stay with source", "return-source-message");
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "a",
      origin: "manual",
      requestId: "return-to-source",
      expectedRevision: store.engineRouting("codex").revision,
    });

    const restarted = new AgentRegistry(store.filename);
    expect(restarted.conversation(conversation.id)?.migration).toBeNull();
    expect(restarted.pendingDeliveries(conversation.id)).toMatchObject([{
      clientMessageId: "return-source-message",
      state: "failed",
      generationId: null,
      error: expect.stringContaining("migration was stopped"),
    }]);
    const delivered: string[] = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, restarted);

    expect(delivered).toEqual([]);
    expect(restarted.pendingDeliveries(conversation.id)).toHaveLength(1);
  });

  test("A to B to A preserves one owner and carries unsent input across the commit (#1709)", async () => {
    const store = registry();
    store.reconcileConversations([observation("/a.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/a.jsonl")!;
    const firstRevision = store.engineRouting("codex").revision;
    const firstIntent = store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "to-b", expectedRevision: firstRevision });
    const held = store.holdDelivery(conversation.id, "continue", "client-1");
    expect(store.holdDelivery(conversation.id, "continue", "client-1").id).toBe(held.id);
    await advanceConversationMigration(conversation.id, store, provider(["/b.jsonl"]));
    const committedOnce = store.conversation(conversation.id)!;
    const successor = committedOnce.generations.at(-1)!;
    expect(commitCurrentSuccessor(store, conversation.id, { id: successor.id, path: successor.path, accountId: successor.accountId }, committedOnce.migration!.revision).generations).toHaveLength(2);
    const delivered: string[] = [];
    await drainHeldDeliveries(conversation.id, { async deliver(input) { delivered.push(input.clientMessageId); return "delivered"; } }, store);
    expect(delivered).toEqual(["client-1"]);
    expect(store.snapshot().heldDeliveries[held.id]).toMatchObject({ state: "delivered", attempts: 1, generationId: successor.id });
    const fresh = store.holdDelivery(conversation.id, "fresh fixture", "client-1-fresh");
    await drainHeldDeliveries(conversation.id, { async deliver(input) { delivered.push(input.clientMessageId); return "delivered"; } }, store);
    expect(delivered).toEqual(["client-1", "client-1-fresh"]);
    expect(store.snapshot().heldDeliveries[fresh.id]).toMatchObject({ state: "delivered", attempts: 1 });
    store.setMigrationIntentState(firstIntent.id, "complete");

    store.reconcileConversations([observation("/b.jsonl", "b", "idle")]);
    const secondRevision = store.engineRouting("codex").revision;
    store.commitMigrationIntent({ engine: "codex", targetId: "a", origin: "manual", requestId: "to-a", expectedRevision: secondRevision });
    const final = await advanceConversationMigration(conversation.id, store, provider(["/a2.jsonl"]));
    expect(final.id).toBe(conversation.id);
    expect(final.generations.map((generation) => generation.path)).toEqual(["/a.jsonl", "/b.jsonl", "/a2.jsonl"]);
    expect(final.generations.at(-1)?.launchProfile).toMatchObject({ cwd: "/repo", model: "gpt-5.6-terra", effort: "high", fast: true, permissionMode: "never", title: "Title /a.jsonl" });
    expect(final.generations.at(-1)?.launchProfile.goal?.objective).toBe("Ship");
    expect(final.generations.at(-1)?.launchProfile.plan?.current).toBe("Implement");
  });

  test("retargeting ends the attempt it interrupted as unverified, payload kept, and carries the unattempted input to the new commit (#1709)", async () => {
    const store = registry();
    store.reconcileConversations([observation("/delivery-source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/delivery-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "delivery-to-b",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const old = store.holdDelivery(conversation.id, "fixture payload", "delivery-retarget");
    await advanceConversationMigration(conversation.id, store, provider(["/delivery-b.jsonl"]));
    expect(store.snapshot().heldDeliveries[old.id]).toMatchObject({ state: "assigned", attempts: 0 });
    const firstFresh = store.holdDelivery(conversation.id, "fresh fixture", "delivery-retarget-fresh");

    await drainHeldDeliveries(conversation.id, {
      async deliver() {
        store.commitMigrationIntent({
          engine: "codex",
          targetId: "c",
          origin: "manual",
          requestId: "delivery-to-c",
          expectedRevision: store.engineRouting("codex").revision,
        });
        return "held";
      },
    }, store);

    expect(store.conversation(conversation.id)?.migration).toMatchObject({ targetId: "c", phase: "waiting-turn" });
    /* The carried input went first and its attempt was interrupted by the retarget; the later one never started. */
    expect(store.snapshot().heldDeliveries[old.id]).toMatchObject({ state: "held", attempts: 1, generationId: null });
    expect(store.snapshot().heldDeliveries[firstFresh.id]).toMatchObject({
      clientMessageId: "delivery-retarget-fresh",
      state: "assigned",
      attempts: 0,
    });

    await advanceConversationMigration(conversation.id, store, provider(["/delivery-c.jsonl"]));
    expect(store.snapshot().heldDeliveries[old.id]).toMatchObject({
      state: "failed",
      attempts: 1,
      text: "fixture payload",
      generationId: null,
      error: expect.stringContaining("may have reached the previous account"),
    });
    const retargeted = store.conversation(conversation.id)!.generations.at(-1)!;
    expect(store.snapshot().heldDeliveries[firstFresh.id]).toMatchObject({ state: "assigned", attempts: 0, generationId: retargeted.id });
    const delivered: string[] = [];
    const secondFresh = store.holdDelivery(conversation.id, "new fixture", "delivery-after-retarget");
    await drainHeldDeliveries(conversation.id, {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, store);
    expect(delivered).toEqual(["delivery-retarget-fresh", "delivery-after-retarget"]);
    expect(store.snapshot().heldDeliveries[secondFresh.id]).toMatchObject({ state: "delivered", attempts: 1 });
  });

  test("restart adopts a persisted two-path Codex receipt and repairs board continuity", async () => {
    const project = "issue-86-restart-two-path";
    const sourceForkPath = "/source-account/restart-fork.jsonl";
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle", "worker", project)]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "restart", expectedRevision: store.engineRouting("codex").revision });
    const revision = store.conversation(conversation.id)!.migration!.revision;
    store.transitionConversationMigration(conversation.id, revision, ["requested"], { phase: "preparing" });
    store.transitionConversationMigration(conversation.id, revision, ["preparing"], { phase: "successor-starting" });
    const receipt: ProviderReceipt = {
      operationId: store.conversation(conversation.id)!.migration!.operationId,
      nativeId: "native-b",
      path: "/b.jsonl",
      continuityPaths: [sourceForkPath],
      historyHash: "hash",
      host: { kind: "codex-app-server", identity: "host", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
    };
    store.transitionConversationMigration(conversation.id, revision, ["successor-starting"], { phase: "verifying", providerReceipt: receipt });
    const closed = mutateBoard(project, boardFor(project).revision, [{ kind: "close", path: "/source.jsonl" }]);
    expect(closed.ok).toBeTrue();

    const restarted = new AgentRegistry(store.filename);
    const counts = { create: 0, verify: 0 };
    const final = await advanceConversationMigration(conversation.id, restarted, provider([], counts));
    expect(counts).toEqual({ create: 0, verify: 1 });
    expect(final.generations.at(-1)?.path).toBe("/b.jsonl");
    expect(boardFor(project)).toMatchObject({
      pathAliases: { "/source.jsonl": "/b.jsonl", [sourceForkPath]: "/b.jsonl" },
      prefs: { hidden: ["/source.jsonl", "/b.jsonl"], manual: [] },
    });
  });

  test("busy sessions wait for authoritative terminal evidence", async () => {
    const store = registry();
    store.reconcileConversations([observation("/busy.jsonl", "a", "busy")]);
    const conversation = store.conversationForPath("/busy.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "terminal", expectedRevision: store.engineRouting("codex").revision });
    const counts = { create: 0, verify: 0 };
    await advanceConversationMigration(conversation.id, store, provider(["/b.jsonl"], counts));
    expect(counts.create).toBe(0);
    store.reconcileConversations([observation("/busy.jsonl", "a", "terminal")]);
    const final = await advanceConversationMigration(conversation.id, store, provider(["/b.jsonl"], counts));
    expect(counts.create).toBe(1);
    expect(final.migration?.phase).toBe("committed");
  });

  test("inventory changes fence stale previews and preserve durable profile ownership", () => {
    const store = registry();
    const initial = observation("/owned.jsonl", "a", "idle");
    store.reconcileConversations([initial]);
    const staleRevision = store.engineRouting("codex").revision;
    const refreshed = observation("/owned.jsonl", "b", "busy", "root");
    refreshed.launchProfile.goal = null;
    refreshed.launchProfile.plan = null;
    store.reconcileConversations([refreshed]);

    const current = store.conversationForPath("/owned.jsonl")!;
    expect(current.generations.at(-1)?.launchProfile).toMatchObject({ role: "root" });
    expect(current.generations.at(-1)?.launchProfile.goal?.objective).toBe("Ship");
    expect(current.generations.at(-1)?.launchProfile.plan?.current).toBe("Implement");
    expect(store.engineRouting("codex").revision).toBeGreaterThan(staleRevision);
    expect(() => store.commitMigrationIntent({ engine: "codex", targetId: "c", origin: "manual", requestId: "stale-scope", expectedRevision: staleRevision }))
      .toThrow(MigrationRevisionError);
  });

  test("stopping a migration terminalizes held input and never drains it after restart", async () => {
    const store = registry();
    store.reconcileConversations([observation("/stopped-source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/stopped-source.jsonl")!;
    const intent = store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "stop-with-held-input",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const held = store.holdDelivery(conversation.id, "old queued input", "stopped-held-input");

    store.setMigrationIntentState(intent.id, "stopped", intent.revision);

    const restarted = new AgentRegistry(store.filename);
    const cancelled = restarted.snapshot().heldDeliveries[held.id]!;
    expect(cancelled).toMatchObject({
      state: "failed",
      attempts: 0,
      generationId: null,
      deliveredAt: null,
    });
    expect(cancelled.error).toContain("migration was stopped");
    const delivered: string[] = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, restarted);
    expect(delivered).toEqual([]);
    expect(restarted.snapshot().heldDeliveries[held.id]).toEqual(cancelled);
  });

  test("upgrade reconciliation terminalizes an assigned delivery with no migration ownership", async () => {
    const store = registry();
    store.reconcileConversations([observation("/upgrade-source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/upgrade-source.jsonl")!;
    const assigned = store.holdDelivery(conversation.id, "fixture payload", "upgrade-assigned");
    expect(assigned).toMatchObject({ state: "assigned", attempts: 0 });
    expect(store.conversation(conversation.id)?.migration).toBeNull();

    const restarted = new AgentRegistry(store.filename);
    const delivered: string[] = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, restarted);

    expect(delivered).toEqual([]);
    expect(restarted.snapshot().heldDeliveries[assigned.id]).toMatchObject({
      state: "failed",
      attempts: 0,
      generationId: null,
      deliveredAt: null,
      error: expect.stringContaining("fresh delivery action"),
    });
  });

  test("a runtime synchronization reservation survives migration ticks until its owner appears", async () => {
    const store = registry();
    store.reconcileConversations([observation("/deployment-window.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/deployment-window.jsonl")!;
    const generation = conversation.generations.at(-1)!;
    store.upsert({
      key: { engine: conversation.engine, sessionId: generation.id },
      artifactPath: generation.path,
      cwd: generation.launchProfile.cwd,
      accountId: generation.accountId,
      launchProfile: generation.launchProfile,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:deployment-window",
        process: { pid: 101, startIdentity: "runtime-before-restart" },
        eventCursor: 17,
        protocolVersion: "v2",
        writerClaimEpoch: 4,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 4,
      claimOwner: "structured-host:runtime-before-restart",
      pendingAction: null,
    });
    expect(await enqueueStructuredMessage({
      path: generation.path,
      conversationId: conversation.id,
      clientMessageId: "deployment-window",
      text: "fixture payload",
      hasImages: false,
    }, {
      enabled: () => true,
      client: () => null,
      registry: () => store,
      requestMigrationTick: () => {},
    })).toMatchObject({ ok: true, outcome: "held" });

    const duringDeployment = new AgentRegistry(store.filename);
    let hostReady = false;
    const delivered: string[] = [];
    const delivery = {
      async deliver({ clientMessageId }: { clientMessageId: string }) {
        if (!hostReady) return "held" as const;
        delivered.push(clientMessageId);
        return "delivered" as const;
      },
    };
    await recoverConversationDeliveries(provider([]), delivery, duringDeployment);
    await recoverConversationDeliveries(provider([]), delivery, duringDeployment);
    expect(duringDeployment.pendingDeliveries(conversation.id)[0]).toMatchObject({ state: "assigned" });

    hostReady = true;
    await recoverConversationDeliveries(provider([]), delivery, duringDeployment);

    expect(delivered).toEqual(["deployment-window"]);
    expect(duringDeployment.pendingDeliveries(conversation.id)).toEqual([]);
  });

  test("more than one hundred upgrade-orphan cancellations retain their audit records", async () => {
    const store = registry();
    store.reconcileConversations([observation("/orphan-retention.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/orphan-retention.jsonl")!;
    const ids: string[] = [];
    for (let batch = 0; batch < 2; batch += 1) {
      for (let index = 0; index < 60; index += 1) {
        ids.push(store.holdDelivery(
          conversation.id,
          "fixture payload",
          `upgrade-orphan-${batch}-${index}`,
        ).id);
      }
      await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);
    }

    store.compactDeliveryReservations();
    const snapshot = store.snapshot();
    expect(ids.every((id) => snapshot.heldDeliveries[id]?.state === "failed")).toBeTrue();
    expect(ids.every((id) =>
      snapshot.heldDeliveries[id]?.error?.startsWith(MIGRATION_DELIVERY_CANCELLATION_PREFIX))).toBeTrue();
  });

  test("successor start failure rollback re-arms held delivery on the restored source host", async () => {
    const store = registry();
    store.reconcileConversations([observation("/restored-source.jsonl", "origin", "idle")]);
    const conversation = store.conversationForPath("/restored-source.jsonl")!;
    const sourceGeneration = conversation.generations.at(-1)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "successor",
      origin: "manual",
      requestId: "rollback-with-held-delivery",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const held = store.holdDelivery(conversation.id, "deliver after rollback", "client-rollback");
    const failed = await advanceConversationMigration(conversation.id, store, {
      virtualSource: true,
      async create() { throw new Error("successor fixture failed to start"); },
      async verify() { throw new Error("verification must not run"); },
    });
    expect(failed.migration?.phase).toBe("failed-recoverable");

    store.rollbackConversationMigration(conversation.id, failed.migration!.revision);
    const restarted = new AgentRegistry(store.filename);
    expect(restarted.pendingDeliveries(conversation.id)[0]).toMatchObject({
      state: "assigned",
      generationId: sourceGeneration.id,
      attempts: 0,
      error: null,
    });
    expect(await terminalizeStaleUndeliverableHeldDeliveries(restarted)).toEqual([]);

    const delivered: Array<{ clientMessageId: string; path: string; text: string }> = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver({ clientMessageId, path, delivery }) {
        delivered.push({ clientMessageId, path, text: delivery.text });
        return "delivered";
      },
    }, restarted);

    expect(delivered).toEqual([{
      clientMessageId: "client-rollback",
      path: sourceGeneration.path,
      text: "deliver after rollback",
    }]);
    expect(restarted.snapshot().heldDeliveries[held.id]).toMatchObject({
      state: "delivered",
      attempts: 1,
      error: null,
    });
  });

  /** Builds a conversation whose migration rolled back an hour ago (#972),
      plus one held delivery the rollback owned and one held delivery sent
      afterwards. The rollback timestamp is backdated on disk because the
      registry stamps it with the real clock, and the trap under test needs
      deliveries that are clearly younger than the rollback. */
  function rolledBackResidue(pathname: string, requestId: string) {
    const store = registry();
    store.reconcileConversations([observation(pathname, "a", "idle")]);
    const conversation = store.conversationForPath(pathname)!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId,
      expectedRevision: store.engineRouting("codex").revision,
    });
    const revision = store.conversation(conversation.id)!.migration!.revision;
    store.rollbackConversationMigration(conversation.id, revision);
    const rolledBackAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const snapshot = store.snapshot();
    snapshot.conversations[conversation.id]!.migration!.updatedAt = rolledBackAt;
    const heldRecord = (id: string, createdAt: string) => ({
      id,
      conversationId: conversation.id,
      text: "fixture payload",
      createdAt,
      clientMessageId: id,
      payloadKind: "text",
      runtimeImages: [],
      contentDigest: null,
      artifactPaths: [],
      state: "held",
      generationId: null,
      attempts: 0,
      assignedAt: null,
      deliveredAt: null,
      error: null,
    }) as unknown as (typeof snapshot.heldDeliveries)[string];
    snapshot.heldDeliveries["owned-by-rollback"] = {
      ...heldRecord("owned-by-rollback", new Date(Date.parse(rolledBackAt) - 60 * 60_000).toISOString()),
      /* Held by the migration that rolled back, as the registry records it since #1705. */
      fencedBy: snapshot.conversations[conversation.id]!.migration!.operationId,
    };
    snapshot.heldDeliveries["held-after-rollback"] = heldRecord("held-after-rollback", new Date().toISOString());
    fs.writeFileSync(store.filename, JSON.stringify(snapshot));
    return { store: new AgentRegistry(store.filename), conversation };
  }

  test("reconciliation settles only the deliveries a rolled-back migration owned (issue 972)", async () => {
    const { store, conversation } = rolledBackResidue("/rolled-back-source.jsonl", "rolled-back-owned");
    const assigned = store.holdDelivery(conversation.id, "sent after the rollback", "post-rollback-assigned");
    expect(assigned).toMatchObject({ state: "assigned", attempts: 0 });

    const delivered: string[] = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, store);

    expect(delivered).toEqual(["post-rollback-assigned"]);
    expect(store.snapshot().heldDeliveries["owned-by-rollback"]).toMatchObject({
      state: "failed",
      attempts: 0,
      generationId: null,
      deliveredAt: null,
      error: expect.stringContaining("rolled back"),
    });
    expect(store.snapshot().heldDeliveries[assigned.id]).toMatchObject({ state: "delivered", attempts: 1, error: null });
    expect(store.snapshot().heldDeliveries["held-after-rollback"]).toMatchObject({ state: "held", attempts: 0, error: null });
  });

  test("reconciliation spares the same reservation reauthorized after rollback (issue 972)", async () => {
    const store = registry();
    store.reconcileConversations([observation("/rolled-back-reauthorized.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/rolled-back-reauthorized.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "rolled-back-reauthorized",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const original = store.holdDelivery(conversation.id, "send again", "rolled-back-reauthorized");
    const revision = store.conversation(conversation.id)!.migration!.revision;
    store.rollbackConversationMigration(conversation.id, revision);
    const reauthorized = store.holdDelivery(conversation.id, "send again", "rolled-back-reauthorized");

    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);

    expect(reauthorized.id).toBe(original.id);
    expect(store.snapshot().heldDeliveries[reauthorized.id]).toMatchObject({
      state: "delivered",
      attempts: 1,
      error: null,
    });
  });

  test("reconciliation rechecks rollback ownership after reading pending deliveries (issue 972)", async () => {
    const { store, conversation } = rolledBackResidue(
      "/rolled-back-reauthorized-race.jsonl",
      "rolled-back-reauthorized-race",
    );
    const pendingDeliveries = store.openDeliveries.bind(store);
    const reauthorized = { id: null as string | null };
    store.openDeliveries = (conversationId) => {
      const pending = pendingDeliveries(conversationId);
      if (!reauthorized.id && pending.some((item) => item.id === "owned-by-rollback")) {
        reauthorized.id = store.holdDelivery(
          conversation.id,
          "fixture payload",
          "owned-by-rollback",
        ).id;
      }
      return pending;
    };

    await recoverConversationDeliveries(provider([]), { async deliver() { return "delivered"; } }, store);

    expect(reauthorized.id).toBe("owned-by-rollback");
    expect(store.snapshot().heldDeliveries[reauthorized.id!]).toMatchObject({
      state: "delivered",
      attempts: 1,
      error: null,
    });
  });

  test("post-rollback deliveries survive coordinator, settling sweep, and the next coordinator tick (issue 972)", async () => {
    const { store, conversation } = rolledBackResidue("/rolled-back-repeat.jsonl", "rolled-back-repeat");
    const assigned = store.holdDelivery(conversation.id, "sent after the rollback", "post-rollback-repeat");
    const port = { async deliver() { return "delivered" as const; } };

    await recoverConversationDeliveries(provider([]), port, store);
    await recoverConversationDeliveries(provider([]), port, store);
    await terminalizeStaleUndeliverableHeldDeliveries(store);
    await recoverConversationDeliveries(provider([]), port, store);

    expect(store.conversation(conversation.id)?.migration).toMatchObject({ phase: "rolled-back" });
    expect(store.snapshot().heldDeliveries[assigned.id]).toMatchObject({ state: "delivered", attempts: 1, error: null });
    expect(store.snapshot().heldDeliveries["held-after-rollback"]).toMatchObject({ state: "held", attempts: 0, error: null });
  });

  test("reaper-first ordering: reconciliation spares post-rollback deliveries while residue remains (issue 972)", async () => {
    const { store, conversation } = rolledBackResidue("/rolled-back-reaper-first.jsonl", "rolled-back-reaper-first");
    const assigned = store.holdDelivery(conversation.id, "sent after the rollback", "post-rollback-reaper-first");

    expect(await terminalizeStaleUndeliverableHeldDeliveries(store)).toEqual(["owned-by-rollback"]);
    expect(store.conversation(conversation.id)?.migration).toMatchObject({ phase: "rolled-back" });
    const delivered: string[] = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, store);

    expect(delivered).toEqual(["post-rollback-reaper-first"]);
    expect(store.snapshot().heldDeliveries[assigned.id]).toMatchObject({ state: "delivered", attempts: 1, error: null });
    expect(store.snapshot().heldDeliveries["held-after-rollback"]).toMatchObject({ state: "held", attempts: 0, error: null });
  });

  test("a fresh explicit delivery after cancellation still requires current generation ownership", () => {
    const store = registry();
    store.reconcileConversations([observation("/fresh-after-stop.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/fresh-after-stop.jsonl")!;
    const intent = store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "cancel-before-fresh-delivery",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const old = store.holdDelivery(conversation.id, "old input", "old-input");
    store.setMigrationIntentState(intent.id, "stopped", intent.revision);
    expect(store.snapshot().heldDeliveries[old.id]).toMatchObject({ state: "failed", attempts: 0 });

    const fresh = store.holdDelivery(conversation.id, "fresh input", "fresh-input");
    const current = store.conversation(conversation.id)!.generations.at(-1)!;
    expect(fresh).toMatchObject({ state: "assigned", generationId: current.id, attempts: 0 });
    expect(store.beginDeliveryAttempt(fresh.id, "superseded-generation")).toBeNull();
    expect(store.beginDeliveryAttempt(fresh.id, current.id)).toMatchObject({
      state: "delivery-uncertain",
      generationId: current.id,
      attempts: 1,
    });
    store.recordDeliveryOutcome(fresh.id, "delivered");
    expect(store.snapshot().heldDeliveries[fresh.id]?.state).toBe("delivered");
    expect(store.snapshot().heldDeliveries[old.id]).toMatchObject({ state: "failed", attempts: 0 });
  });

  test("migration commit preserves the root goal and carries pre-migration queued input (#1709)", async () => {
    const store = registry();
    store.reconcileConversations([observation("/root.jsonl", "a", "idle", "root")]);
    const conversation = store.conversationForPath("/root.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "root-lifecycle", expectedRevision: store.engineRouting("codex").revision });
    const old = store.holdDelivery(conversation.id, "fixture payload", "root-delivery");
    const delivered: string[] = [];
    await recoverConversationDeliveries(provider(["/root-successor.jsonl"]), {
      async deliver(input) {
        delivered.push(input.clientMessageId);
        return "delivered";
      },
    }, store);

    const committed = store.conversation(conversation.id)!;
    const successor = committed.generations.at(-1)!;
    expect(committed.migration).toMatchObject({ phase: "committed" });
    expect(successor.launchProfile).toMatchObject({ role: "root", goal: { objective: "Ship", status: "active" } });
    expect(delivered).toEqual(["root-delivery"]);
    expect(store.snapshot().heldDeliveries[old.id]).toMatchObject({ state: "delivered", attempts: 1, generationId: successor.id });

    const fresh = store.holdDelivery(conversation.id, "fresh fixture payload", "fresh-root-delivery");
    expect(fresh).toMatchObject({ state: "assigned", generationId: successor.id, attempts: 0 });
    await drainHeldDeliveries(conversation.id, { async deliver(input) { delivered.push(input.clientMessageId); return "delivered"; } }, store);
    expect(delivered).toEqual(["root-delivery", "fresh-root-delivery"]);
  });

  test("migration commit carries input assigned before the intent existed (#1709)", async () => {
    const store = registry();
    store.reconcileConversations([observation("/pre-intent-assigned.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/pre-intent-assigned.jsonl")!;
    const assigned = store.holdDelivery(conversation.id, "fixture payload", "pre-intent-assigned");
    expect(assigned).toMatchObject({ state: "assigned", attempts: 0 });
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "commit-pre-intent-assigned",
      expectedRevision: store.engineRouting("codex").revision,
    });

    const delivered: string[] = [];
    await recoverConversationDeliveries(provider(["/pre-intent-successor.jsonl"]), {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, store);

    expect(delivered).toEqual(["pre-intent-assigned"]);
    expect(store.snapshot().heldDeliveries[assigned.id]).toMatchObject({ state: "delivered", attempts: 1, error: null });
  });

  test("a fresh assigned reservation on a committed migration converges on the next tick", async () => {
    const store = registry();
    store.reconcileConversations([observation("/committed-fresh-source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/committed-fresh-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "committed-fresh",
      expectedRevision: store.engineRouting("codex").revision,
    });
    await advanceConversationMigration(conversation.id, store, provider(["/committed-fresh-target.jsonl"]));
    const current = store.conversation(conversation.id)!.generations.at(-1)!;
    const fresh = store.holdDelivery(conversation.id, "fresh fixture", "committed-fresh");
    expect(fresh).toMatchObject({ state: "assigned", generationId: current.id, attempts: 0 });

    const delivered: string[] = [];
    await recoverConversationDeliveries(provider([]), {
      async deliver({ clientMessageId }) {
        delivered.push(clientMessageId);
        return "delivered";
      },
    }, store);

    expect(delivered).toEqual(["committed-fresh"]);
    expect(store.pendingDeliveries(conversation.id)).toEqual([]);
  });

  test("an ambiguous held delivery is claimed once and never replayed automatically", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "uncertain", expectedRevision: store.engineRouting("codex").revision });
    await advanceConversationMigration(conversation.id, store, provider(["/target.jsonl"]));
    store.holdDelivery(conversation.id, "fresh fixture", "client-uncertain");
    let attempts = 0;
    const uncertain = { async deliver() { attempts += 1; throw new Error("transport result lost"); } };

    await drainHeldDeliveries(conversation.id, uncertain, store);
    await drainHeldDeliveries(conversation.id, uncertain, store);

    expect(attempts).toBe(1);
    expect(store.pendingDeliveries(conversation.id)[0]).toMatchObject({ state: "delivery-uncertain", attempts: 1 });
    store.rollbackConversationMigration(conversation.id, store.conversation(conversation.id)!.migration!.revision);
    expect(store.pendingDeliveries(conversation.id)[0]).toMatchObject({
      state: "failed",
      attempts: 1,
      error: expect.stringContaining("migration was rolled back"),
    });
    expect(store.pendingDeliveries(conversation.id)[0]?.error).toContain("may have been delivered");
  });

  test("a durable delivery port reconciles its uncertain claim to journal completion", async () => {
    const store = registry();
    store.reconcileConversations([observation("/structured.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/structured.jsonl")!;
    store.holdDelivery(conversation.id, "send through the structured host", "structured-held");
    const calls: string[] = [];
    const durable = {
      async deliver() {
        calls.push("deliver");
        return "delivery-uncertain" as const;
      },
      async reconcileUncertain() {
        calls.push("reconcile");
        return "delivered" as const;
      },
    };

    await drainHeldDeliveries(conversation.id, durable, store);
    expect(store.pendingDeliveries(conversation.id)[0]).toMatchObject({
      state: "delivery-uncertain",
      attempts: 1,
    });

    await drainHeldDeliveries(conversation.id, durable, store);

    expect(calls).toEqual(["deliver", "reconcile"]);
    expect(store.pendingDeliveries(conversation.id)).toEqual([]);
  });

  test("a rapid retarget fences a stale provider result", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "to-b", expectedRevision: store.engineRouting("codex").revision });
    const staleProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        store.commitMigrationIntent({ engine: "codex", targetId: "c", origin: "manual", requestId: "to-c", expectedRevision: store.engineRouting("codex").revision });
        return {
          operationId: input.operationId,
          nativeId: "stale-b",
          path: "/stale-b.jsonl",
          continuityPaths: [],
          historyHash: "stale",
          host: { kind: "codex-app-server", identity: "stale", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
        };
      },
      async verify() {},
    };
    const latest = await advanceConversationMigration(conversation.id, store, staleProvider);
    expect(latest.migration).toMatchObject({ targetId: "c", phase: "requested" });
    expect(latest.generations).toHaveLength(1);
  });

  test("retry preserves an ambiguous Codex fork operation id", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "ambiguous-fork", expectedRevision: store.engineRouting("codex").revision });
    const operations: string[] = [];
    const ambiguousProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        operations.push(input.operationId);
        if (operations.length === 1) throw new CodexForkOutcomeUnknownError();
        input.recordContinuityPath("/recovered-fork.jsonl");
        return { operationId: input.operationId, nativeId: "recovered", path: "/recovered.jsonl", continuityPaths: ["/recovered-fork.jsonl"], historyHash: "hash", host: { kind: "codex-app-server", identity: "recovered", epoch: 1, verifiedAt: "now" } };
      },
      async verify() {},
    };
    const failed = await advanceConversationMigration(conversation.id, store, ambiguousProvider);
    expect(failed).toMatchObject({ migration: { phase: "failed-recoverable", errorCode: "codex-fork-outcome-unknown" } });
    store.retryConversationMigration(conversation.id, failed.migration!.revision);
    const committed = await advanceConversationMigration(conversation.id, store, ambiguousProvider);
    expect(committed.migration).toMatchObject({ phase: "committed" });
    expect(operations).toEqual([operations[0]!, operations[0]!]);
  });

  test("reconciliation retries a durable stale-successor cleanup after restart", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "cleanup-retry", expectedRevision: store.engineRouting("codex").revision });
    let cleanupAttempts = 0;
    const cleanupProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) { return { operationId: input.operationId, nativeId: "stale", path: "/stale.jsonl", continuityPaths: [], historyHash: "hash", host: { kind: "claude-stream", identity: "%9:99", epoch: 1, verifiedAt: "now" } }; },
      async verify() { throw new Error("verification failed"); },
      async cleanup() { cleanupAttempts += 1; if (cleanupAttempts === 1) throw new Error("tmux unavailable"); },
    };
    await advanceConversationMigration(conversation.id, store, cleanupProvider);
    expect(Object.keys(store.snapshot().pendingSuccessorCleanups)).toHaveLength(1);
    const restarted = new AgentRegistry(store.filename);
    await recoverConversationDeliveries(cleanupProvider, { async deliver() { return "delivered"; } }, restarted);
    expect(cleanupAttempts).toBe(2);
    expect(Object.keys(restarted.snapshot().pendingSuccessorCleanups)).toHaveLength(0);
  });

  test("retarget, Stop, and Keep persist abandoned successor cleanup across restart", async () => {
    for (const action of ["retarget", "stop", "keep"] as const) {
      const store = registry();
      const sourcePath = `/abandoned-${action}.jsonl`;
      store.reconcileConversations([observation(sourcePath, "a", "idle")]);
      const conversation = store.conversationForPath(sourcePath)!;
      const intent = store.commitMigrationIntent({
        engine: "codex",
        targetId: "b",
        origin: "manual",
        requestId: `abandon-${action}`,
        expectedRevision: store.engineRouting("codex").revision,
      });
      const revision = store.conversation(conversation.id)!.migration!.revision;
      store.transitionConversationMigration(conversation.id, revision, ["requested"], { phase: "preparing" });
      store.transitionConversationMigration(conversation.id, revision, ["preparing"], { phase: "successor-starting" });
      const receipt: ProviderReceipt = {
        operationId: store.conversation(conversation.id)!.migration!.operationId,
        nativeId: `successor-${action}`,
        path: `/successor-${action}.jsonl`,
        continuityPaths: [],
        historyHash: `hash-${action}`,
        host: { kind: "codex-app-server", identity: `host-${action}`, epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
      };
      store.transitionConversationMigration(conversation.id, revision, ["successor-starting"], { phase: "verifying", providerReceipt: receipt });

      if (action === "retarget") {
        store.commitMigrationIntent({
          engine: "codex",
          targetId: "c",
          origin: "manual",
          requestId: "retarget-to-c",
          expectedRevision: store.engineRouting("codex").revision,
        });
      } else if (action === "stop") {
        store.setMigrationIntentState(intent.id, "stopped", intent.revision);
      } else {
        store.rollbackConversationMigration(conversation.id, revision);
      }

      const restarted = new AgentRegistry(store.filename);
      expect(Object.values(restarted.snapshot().pendingSuccessorCleanups)).toMatchObject([{ receipt: { nativeId: `successor-${action}` } }]);
      const cleaned: string[] = [];
      const cleanupProvider: SuccessorProviderPort = {
        virtualSource: true,
        async create() { throw new SuccessorPendingError(); },
        async verify() {},
        async cleanup(value) { cleaned.push(value.nativeId); },
      };
      await recoverConversationDeliveries(cleanupProvider, { async deliver() { return "delivered"; } }, restarted);
      await recoverConversationDeliveries(cleanupProvider, { async deliver() { return "delivered"; } }, restarted);
      expect(cleaned).toEqual([`successor-${action}`]);
      expect(Object.keys(restarted.snapshot().pendingSuccessorCleanups)).toHaveLength(0);
      expect(restarted.conversation(conversation.id)?.generations).toHaveLength(1);
    }
  });

  test("retiring a migration target cleans its successor and cancels held input after restart", async () => {
    for (const engine of ["claude", "codex"] as const) {
      const store = registry();
      const sourcePath = `/retired-target-${engine}.jsonl`;
      store.reconcileConversations([{ ...observation(sourcePath, "a", "idle"), engine }]);
      const conversation = store.conversationForPath(sourcePath)!;
      const intent = store.commitMigrationIntent({
        engine,
        targetId: "b",
        origin: "manual",
        requestId: `retire-target-${engine}`,
        expectedRevision: store.engineRouting(engine).revision,
      });
      const revision = store.conversation(conversation.id)!.migration!.revision;
      store.transitionConversationMigration(conversation.id, revision, ["requested"], { phase: "preparing" });
      store.transitionConversationMigration(conversation.id, revision, ["preparing"], { phase: "successor-starting" });
      const receipt: ProviderReceipt = {
        operationId: store.conversation(conversation.id)!.migration!.operationId,
        nativeId: `retired-successor-${engine}`,
        path: `/retired-successor-${engine}.jsonl`,
        continuityPaths: [],
        historyHash: `retired-hash-${engine}`,
        host: engine === "codex"
          ? { kind: "codex-app-server", identity: `retired-${engine}`, epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" }
          : { kind: "claude-stream", identity: `retired-${engine}`, epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
      };
      store.transitionConversationMigration(conversation.id, revision, ["successor-starting"], { phase: "verifying", providerReceipt: receipt });
      store.holdDelivery(conversation.id, `continue-${engine}`, `client-${engine}`);

      store.retireAccount(engine, "b", "default");

      const restarted = new AgentRegistry(store.filename);
      expect(restarted.snapshot().migrationIntents[intent.id]?.state).toBe("stopped");
      expect(restarted.conversation(conversation.id)?.migration).toBeNull();
      expect(Object.values(restarted.snapshot().pendingSuccessorCleanups)).toMatchObject([{ receipt: { nativeId: `retired-successor-${engine}` } }]);
      expect(restarted.pendingDeliveries(conversation.id)).toMatchObject([{
        state: "failed",
        generationId: null,
        error: expect.stringContaining("migration was stopped"),
      }]);

      const cleaned: string[] = [];
      const delivered: string[] = [];
      const cleanupProvider: SuccessorProviderPort = {
        virtualSource: true,
        async create() { throw new SuccessorPendingError(); },
        async verify() {},
        async cleanup(value) { cleaned.push(value.nativeId); },
      };
      const delivery = {
        async deliver({ delivery: item }: { delivery: { text: string } }) {
          delivered.push(item.text);
          return "delivered" as const;
        },
      };
      await recoverConversationDeliveries(cleanupProvider, delivery, restarted);
      await recoverConversationDeliveries(cleanupProvider, delivery, restarted);

      expect(cleaned).toEqual([`retired-successor-${engine}`]);
      expect(delivered).toEqual([]);
      expect(restarted.pendingDeliveries(conversation.id)).toHaveLength(1);
    }
  });

  test("terminal migration races assign late accepted input to the current generation", async () => {
    for (const terminal of ["stop", "commit"] as const) {
      const store = registry();
      const sourcePath = `/late-${terminal}.jsonl`;
      store.reconcileConversations([observation(sourcePath, "a", "idle")]);
      const conversation = store.conversationForPath(sourcePath)!;
      const intent = store.commitMigrationIntent({
        engine: "codex",
        targetId: "b",
        origin: "manual",
        requestId: `late-${terminal}`,
        expectedRevision: store.engineRouting("codex").revision,
        scope: "all",
      });
      const revision = store.conversation(conversation.id)!.migration!.revision;
      if (terminal === "stop") {
        store.setMigrationIntentState(intent.id, "stopped", intent.revision);
      } else {
        store.transitionConversationMigration(conversation.id, revision, ["requested"], { phase: "preparing" });
        store.transitionConversationMigration(conversation.id, revision, ["preparing"], { phase: "successor-starting" });
        store.transitionConversationMigration(conversation.id, revision, ["successor-starting"], {
          phase: "verifying",
          providerReceipt: {
            operationId: store.conversation(conversation.id)!.migration!.operationId,
            nativeId: "late-successor",
            path: "/late-successor.jsonl",
            continuityPaths: [],
            historyHash: "late",
            host: { kind: "codex-app-server", identity: "late", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
          },
        });
        commitCurrentSuccessor(store, conversation.id, {
          id: "late-successor",
          path: "/late-successor.jsonl",
          accountId: "b",
        }, revision);
      }

      const queued = store.holdDelivery(conversation.id, `late-${terminal}`, `late-${terminal}`);
      const current = store.conversation(conversation.id)!.generations.at(-1)!;
      expect(queued).toMatchObject({ state: "assigned", generationId: current.id });
      const delivered: string[] = [];
      await drainHeldDeliveries(conversation.id, {
        async deliver({ delivery }) { delivered.push(delivery.text); return "delivered"; },
      }, store);
      expect(delivered).toEqual([`late-${terminal}`]);
    }
  });

  test("a migration that wins before delivery actuation fences the predecessor", () => {
    const store = registry();
    store.reconcileConversations([observation("/delivery-race.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/delivery-race.jsonl")!;
    const queued = store.holdDelivery(conversation.id, "race", "delivery-race");
    expect(queued.state).toBe("assigned");
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "migration-wins",
      expectedRevision: store.engineRouting("codex").revision,
      scope: "all",
    });

    expect(store.beginDeliveryAttempt(queued.id, queued.generationId!)).toBeNull();
    expect(store.requeueHeldDelivery(queued.id)).toMatchObject({ state: "held", generationId: null });
  });

  test("a waiting-turn migration that wins before delivery actuation fences the predecessor", () => {
    for (const turnState of ["busy", "unknown"] as const) {
      const store = registry();
      const pathname = `/delivery-race-${turnState}.jsonl`;
      store.reconcileConversations([observation(pathname, "a", turnState)]);
      const conversation = store.conversationForPath(pathname)!;
      const queued = store.holdDelivery(conversation.id, `race ${turnState}`, `delivery-race-${turnState}`);
      expect(queued.state).toBe("assigned");
      store.commitMigrationIntent({
        engine: "codex",
        targetId: "b",
        origin: "manual",
        requestId: `migration-wins-${turnState}`,
        expectedRevision: store.engineRouting("codex").revision,
        scope: "all",
      });

      expect(store.conversation(conversation.id)?.migration?.phase).toBe("waiting-turn");
      expect(store.beginDeliveryAttempt(queued.id, queued.generationId!)).toBeNull();
      expect(store.requeueHeldDelivery(queued.id)).toMatchObject({ state: "held", generationId: null });
    }
  });

  test("a delivery attempt that wins first keeps migration waiting until its outcome is durable", async () => {
    const store = registry();
    store.reconcileConversations([observation("/delivery-first.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/delivery-first.jsonl")!;
    const queued = store.holdDelivery(conversation.id, "delivery first", "delivery-first");
    expect(store.beginDeliveryAttempt(queued.id, queued.generationId!)).toMatchObject({ state: "delivery-uncertain" });
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "migration-second",
      expectedRevision: store.engineRouting("codex").revision,
      scope: "all",
    });
    expect(store.conversation(conversation.id)?.migration?.phase).toBe("waiting-turn");
    const counts = { create: 0, verify: 0 };

    await advanceConversationMigration(conversation.id, store, provider(["/after-delivery.jsonl"], counts));
    expect(counts.create).toBe(0);
    store.recordDeliveryOutcome(queued.id, "delivered");
    await advanceConversationMigration(conversation.id, store, provider(["/after-delivery.jsonl"], counts));
    expect(counts.create).toBe(1);
    expect(store.conversation(conversation.id)?.migration?.phase).toBe("committed");
  });

  test("journal completion releases a queued send before waiting-turn migration readiness", async () => {
    const store = registry();
    store.reconcileConversations([observation("/queued-before-migration.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/queued-before-migration.jsonl")!;
    const queued = store.holdDelivery(conversation.id, "queued before migration", "queued-before-migration");
    expect(store.beginDeliveryAttempt(queued.id, queued.generationId!)).toMatchObject({ state: "delivery-uncertain" });
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "b",
      origin: "manual",
      requestId: "migrate-after-queued-send",
      expectedRevision: store.engineRouting("codex").revision,
      scope: "all",
    });
    expect(store.conversation(conversation.id)?.migration?.phase).toBe("waiting-turn");
    const counts = { create: 0, verify: 0 };
    let reconciles = 0;

    await recoverConversationDeliveries(provider(["/after-queued-send.jsonl"], counts), {
      async deliver() {
        throw new Error("uncertain journal delivery was actuated again");
      },
      async reconcileUncertain({ delivery }) {
        reconciles += 1;
        expect(delivery.id).toBe(queued.id);
        return "delivered";
      },
    }, store);

    expect(reconciles).toBe(1);
    expect(counts.create).toBe(1);
    expect(store.pendingDeliveries(conversation.id)).toEqual([]);
    expect(store.conversation(conversation.id)?.migration?.phase).toBe("committed");
  });

  test("a return-to-source retarget cleans a stale successor after clearing migration state", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "to-b-before-return", expectedRevision: store.engineRouting("codex").revision });
    const cleaned: string[] = [];
    let verified = false;
    const staleProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        input.recordContinuityPath("/stale-b.jsonl");
        store.commitMigrationIntent({ engine: "codex", targetId: "a", origin: "manual", requestId: "return-to-a", expectedRevision: store.engineRouting("codex").revision });
        return {
          operationId: input.operationId,
          nativeId: "stale-b",
          path: "/stale-b.jsonl",
          continuityPaths: ["/stale-b.jsonl"],
          historyHash: "stale",
          host: { kind: "codex-app-server", identity: "stale", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
        };
      },
      async verify() { verified = true; },
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    const latest = await advanceConversationMigration(conversation.id, store, staleProvider);

    expect(latest.migration).toBeNull();
    expect(latest.generations).toHaveLength(1);
    expect(verified).toBeFalse();
    expect(cleaned).toEqual(["stale-b"]);
    expect(store.conversationForPath("/stale-b.jsonl")?.id).toBe(conversation.id);
  });

  test("a controller rebind keeps late provider continuity out of the winning migration", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source-rebind.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source-rebind.jsonl")!;
    store.claimConversationReconfigure(conversation.id, {
      operationId: "rebind-old",
      revision: 90,
      accountId: "b",
      profile: { model: "gpt-5.6-sol", effort: "high", fast: false },
    });
    store.requestConversationReseat(conversation.id, "b", { operationId: "rebind-old", revision: 90 });

    let releaseCreate!: () => void;
    let creationStarted!: () => void;
    const creationGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const creating = new Promise<void>((resolve) => { creationStarted = resolve; });
    const cleaned: string[] = [];
    const staleProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        creationStarted();
        await creationGate;
        input.recordContinuityPath("/stale-rebind-b.jsonl");
        return {
          operationId: input.operationId,
          nativeId: "stale-rebind-b",
          path: "/stale-rebind-b.jsonl",
          continuityPaths: ["/stale-rebind-b.jsonl"],
          historyHash: "stale-rebind-b",
          host: { kind: "codex-app-server", identity: "stale-rebind-b", epoch: 1, verifiedAt: "2026-07-20T12:01:00.000Z" },
        };
      },
      async verify() {},
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    /* Both advances stand in for the reconfigure executor that owns the
       switch; a caller that is not the owner defers to it (#1028). */
    const staleAdvance = advanceConversationMigration(conversation.id, store, staleProvider, { reconfigureOperationId: "rebind-old" });
    await creating;
    store.claimConversationReconfigure(conversation.id, {
      operationId: "rebind-new",
      revision: 91,
      accountId: "c",
      profile: { model: "gpt-5.6-terra", effort: "xhigh", fast: true },
    });
    const rebound = store.requestConversationReseat(conversation.id, "c", { operationId: "rebind-new", revision: 91 });
    const winningOperationId = rebound.migration!.operationId;
    releaseCreate();
    await staleAdvance;

    const afterStaleCreate = new AgentRegistry(store.filename).conversation(conversation.id)!;
    expect(afterStaleCreate.migration).toMatchObject({
      targetId: "c",
      operationId: winningOperationId,
    });
    expect(afterStaleCreate.migration?.pendingContinuityPaths).not.toContain("/stale-rebind-b.jsonl");
    expect(afterStaleCreate.continuityPaths).toContain("/stale-rebind-b.jsonl");
    expect(afterStaleCreate.abandonedContinuityPaths).toContain("/stale-rebind-b.jsonl");
    expect(cleaned).toEqual(["stale-rebind-b"]);

    const winningProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        input.recordContinuityPath("/winning-rebind-c.jsonl");
        return {
          operationId: input.operationId,
          nativeId: "winning-rebind-c",
          path: "/winning-rebind-c.jsonl",
          continuityPaths: ["/winning-rebind-c.jsonl"],
          historyHash: "winning-rebind-c",
          host: { kind: "codex-app-server", identity: "winning-rebind-c", epoch: 1, verifiedAt: "2026-07-20T12:02:00.000Z" },
        };
      },
      async verify() {},
    };
    const committed = await advanceConversationMigration(conversation.id, store, winningProvider, { reconfigureOperationId: "rebind-new" });

    expect(committed.migration).toMatchObject({ phase: "committed" });
    expect(committed.migration?.pendingContinuityPaths).toEqual(["/winning-rebind-c.jsonl"]);
    expect(committed.generations.at(-1)).toMatchObject({ accountId: "c", path: "/winning-rebind-c.jsonl" });
    expect(committed.abandonedContinuityPaths).toContain("/stale-rebind-b.jsonl");
    expect(new AgentRegistry(store.filename).conversation(conversation.id)?.abandonedContinuityPaths)
      .toContain("/stale-rebind-b.jsonl");
  });

  test("a superseded account migration cannot publish its stale successor", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source-a.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source-a.jsonl")!;
    store.requestConversationReseat(conversation.id, "b");
    let releaseVerification!: () => void;
    let verificationStarted!: () => void;
    const verified = new Promise<void>((resolve) => { verificationStarted = resolve; });
    const verificationGate = new Promise<void>((resolve) => { releaseVerification = resolve; });
    const published: string[] = [];
    const cleaned: string[] = [];
    const staleProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        return {
          operationId: input.operationId,
          nativeId: "successor-b",
          path: "/successor-b.jsonl",
          continuityPaths: [],
          historyHash: "successor-b",
          host: { kind: "codex-app-server", identity: "successor-b", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
        };
      },
      async verify() {
        verificationStarted();
        await verificationGate;
      },
      async publishHost(receipt) { published.push(receipt.nativeId); },
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    const staleAdvance = advanceConversationMigration(conversation.id, store, staleProvider);
    await verified;
    const migrationB = store.conversation(conversation.id)!.migration!;
    store.setConversationMigration(conversation.id, {
      ...migrationB,
      targetId: "c",
      revision: migrationB.revision + 1,
      operationId: "reconfigure-c",
      phase: "requested",
      providerReceipt: null,
    });
    releaseVerification();
    const latest = await staleAdvance;

    expect(published).toEqual([]);
    expect(cleaned).toEqual(["successor-b"]);
    expect(latest.migration).toMatchObject({ targetId: "c", operationId: "reconfigure-c" });
    expect(latest.generations).toHaveLength(1);
  });

  test("a newer durable reconfigure effect fences publication before registry retarget", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source-effect-fence.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source-effect-fence.jsonl")!;
    store.requestConversationReseat(conversation.id, "b");
    let current = true;
    const published: string[] = [];
    const cleaned: string[] = [];
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        return {
          operationId: input.operationId,
          nativeId: "effect-fenced-b",
          path: "/effect-fenced-b.jsonl",
          continuityPaths: [],
          historyHash: "effect-fenced-b",
          host: { kind: "codex-app-server", identity: "effect-fenced-b", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
        };
      },
      async verify() { current = false; },
      async publishHost(receipt) { published.push(receipt.nativeId); },
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    const latest = await advanceConversationMigration(conversation.id, store, provider, {
      ownsOperation: async () => current,
    });

    expect(published).toEqual([]);
    expect(cleaned).toEqual(["effect-fenced-b"]);
    expect(latest.generations).toHaveLength(1);
    expect(latest.migration).toMatchObject({ targetId: "b", phase: "verifying" });
  });

  test("a same-target reconfigure takeover preserves the reusable Claude successor", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source-same-target-claude.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source-same-target-claude.jsonl")!;
    store.claimConversationReconfigure(conversation.id, {
      operationId: "same-target-old",
      revision: 80,
      accountId: "b",
      profile: { model: "gpt-5.6-sol", effort: "high", fast: false },
    });
    store.requestConversationReseat(conversation.id, "b", { operationId: "same-target-old", revision: 80 });
    let activeOperation = "same-target-old";
    let verificationStarted!: () => void;
    let releaseVerification!: () => void;
    const verifying = new Promise<void>((resolve) => { verificationStarted = resolve; });
    const verificationGate = new Promise<void>((resolve) => { releaseVerification = resolve; });
    let verificationCount = 0;
    let successorAlive = true;
    const cleaned: string[] = [];
    const published: string[] = [];
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        return {
          operationId: input.operationId,
          nativeId: "same-target-claude-b",
          path: "/same-target-claude-b.jsonl",
          continuityPaths: [],
          historyHash: "same-target-claude-b",
          host: { kind: "claude-stream", identity: "same-target-claude-b", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
        };
      },
      async verify() {
        verificationCount += 1;
        if (verificationCount === 1) {
          verificationStarted();
          await verificationGate;
        }
        if (!successorAlive) throw new Error("reusable Claude successor was cancelled");
      },
      async publishHost(receipt) {
        if (!successorAlive) throw new Error("reusable Claude successor was cancelled");
        published.push(receipt.nativeId);
      },
      async cleanup(receipt) {
        successorAlive = false;
        cleaned.push(receipt.nativeId);
      },
    };

    const oldAdvance = advanceConversationMigration(conversation.id, store, provider, {
      ownsOperation: async () => activeOperation === "same-target-old",
      reconfigureOperationId: "same-target-old",
    });
    await verifying;
    store.claimConversationReconfigure(conversation.id, {
      operationId: "same-target-new",
      revision: 81,
      accountId: "b",
      profile: { model: "gpt-5.6-terra", effort: "xhigh", fast: true },
    });
    activeOperation = "same-target-new";
    releaseVerification();
    await oldAdvance;

    store.requestConversationReseat(conversation.id, "b", { operationId: "same-target-new", revision: 81 });
    const committed = await advanceConversationMigration(conversation.id, store, provider, {
      ownsOperation: async () => activeOperation === "same-target-new",
      reconfigureOperationId: "same-target-new",
    });

    expect(committed.migration).toMatchObject({ phase: "committed" });
    expect(committed.generations.at(-1)?.accountId).toBe("b");
    expect(verificationCount).toBe(2);
    expect(published).toEqual(["same-target-claude-b"]);
    expect(cleaned).toEqual([]);
  });

  test("a newer reconfigure admitted during publication fences the stale successor", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source-publication-fence.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source-publication-fence.jsonl")!;
    store.requestConversationReseat(conversation.id, "b");
    let current = true;
    let publicationStarted!: () => void;
    let releasePublication!: () => void;
    const publicationGate = new Promise<void>((resolve) => { releasePublication = resolve; });
    const publishing = new Promise<void>((resolve) => { publicationStarted = resolve; });
    const cleaned: string[] = [];
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        return {
          operationId: input.operationId,
          nativeId: "publication-fenced-b",
          path: "/publication-fenced-b.jsonl",
          continuityPaths: [],
          historyHash: "publication-fenced-b",
          host: { kind: "codex-app-server", identity: "publication-fenced-b", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
        };
      },
      async verify() {},
      async publishHost() {
        publicationStarted();
        await publicationGate;
      },
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    const staleAdvance = advanceConversationMigration(conversation.id, store, provider, {
      ownsOperation: async () => current,
    });
    await publishing;
    current = false;
    releasePublication();
    const latest = await staleAdvance;

    expect(latest.generations).toHaveLength(1);
    expect(latest.generations.at(-1)?.id).not.toBe("publication-fenced-b");
    expect(latest.migration).toMatchObject({ targetId: "b", phase: "verifying" });
    expect(cleaned).toEqual(["publication-fenced-b"]);
  });

  test("stopping during successor startup fences the stale completion and cleans the discarded successor", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    const intent = store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "stop-during-start", expectedRevision: store.engineRouting("codex").revision });
    const cleaned: string[] = [];
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        store.setMigrationIntentState(intent.id, "stopped");
        input.recordContinuityPath("/discarded-successor.jsonl");
        return {
          operationId: input.operationId,
          nativeId: "discarded-successor",
          path: "/discarded-successor.jsonl",
          continuityPaths: [],
          historyHash: "discarded",
          host: { kind: "codex-app-server", identity: "discarded", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
        };
      },
      async verify() { throw new Error("verification must not run after stop"); },
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    const settled = await advanceConversationMigration(conversation.id, store, provider);

    expect(settled.migration?.phase).toBe("rolled-back");
    expect(settled.generations).toHaveLength(1);
    expect(cleaned).toEqual(["discarded-successor"]);
    expect(store.conversationForPath("/discarded-successor.jsonl")?.id).toBe(conversation.id);
  });

  test("a verification failure releases the successor before returning a recoverable phase", async () => {
    const store = registry();
    store.reconcileConversations([observation("/source.jsonl", "a", "idle")]);
    const conversation = store.conversationForPath("/source.jsonl")!;
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "verification-cleanup", expectedRevision: store.engineRouting("codex").revision });
    const cleaned: string[] = [];
    const provider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        return {
          operationId: input.operationId,
          nativeId: "failed-successor",
          path: "/failed-successor.jsonl",
          continuityPaths: [],
          historyHash: "failed",
          host: { kind: "codex-app-server", identity: "failed", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
        };
      },
      async verify() { throw new Error("durability check failed"); },
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    const failed = await advanceConversationMigration(conversation.id, store, provider);

    expect(failed.migration).toMatchObject({
      phase: "failed-recoverable",
      errorCode: "provider-failed",
      error: "successor provider failed a recoverable preflight",
    });
    expect(JSON.stringify(failed.migration)).not.toContain("durability check failed");
    expect(cleaned).toEqual(["failed-successor"]);
  });

  test("a missing paginated source rollout reports the target history mechanism", async () => {
    const store = registry();
    store.reconcileConversations([observation("/history-source.jsonl", "origin", "idle")]);
    const conversation = store.conversationForPath("/history-source.jsonl")!;
    store.commitMigrationIntent({
      engine: "codex",
      targetId: "successor",
      origin: "manual",
      requestId: "history-unreadable",
      expectedRevision: store.engineRouting("codex").revision,
    });
    const failingProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create() {
        throw new CodexAppServerError(
          "Codex app-server request failed: invalid paginated history lineage for fixture-generation: missing source rollout",
        );
      },
      async verify() { throw new Error("verification must not run"); },
    };

    const failed = await advanceConversationMigration(conversation.id, store, failingProvider);

    expect(failed.migration).toMatchObject({
      phase: "failed-recoverable",
      errorCode: "target-history-unreadable",
      error: "the target account cannot read this conversation's history",
    });
    expect(failed.migration?.error).not.toContain("preflight");
  });

  test("a released dead Codex source can migrate after an unclosed transcript turn", async () => {
    const store = registry();
    const pathname = path.join(path.dirname(store.filename), "released-dead-codex.jsonl");
    fs.writeFileSync(pathname, JSON.stringify({
      type: "event_msg",
      timestamp: "2026-07-22T15:00:00.000Z",
      payload: { type: "task_started" },
    }) + "\n");
    const releasedAt = new Date(fs.statSync(pathname).mtimeMs + 1_000).toISOString();
    store.reconcileConversations([{ ...observation(pathname, "limited", "busy"), observedAt: releasedAt }]);
    const conversation = store.conversationForPath(pathname)!;
    expect(store.requestConversationReseat(conversation.id, "healthy").migration?.phase).toBe("waiting-turn");
    store.reconcileConversations([{
      ...observation(pathname, "limited", "idle"),
      expectedTurnObservedAt: store.conversation(conversation.id)?.turn.observedAt,
      observedAt: releasedAt,
    }]);

    const counts = { create: 0, verify: 0 };
    const writable = fs.openSync(pathname, "a");
    try {
      await advanceConversationMigration(conversation.id, store, provider(["/released-successor.jsonl"], counts));
      expect(counts.create).toBe(0);
      expect(store.conversation(conversation.id)?.migration?.phase).toBe("requested");
    } finally {
      fs.closeSync(writable);
    }

    const advanced = await advanceConversationMigration(conversation.id, store, provider(["/released-successor.jsonl"], counts));
    expect(counts.create).toBe(1);
    expect(advanced.migration?.phase).toBe("committed");
  });

  test("a conversation reseat completes without booking the engine auto-balance outcome or cooldown", async () => {
    const store = registry();
    store.reconcileConversations([
      observation("/reseat-source.jsonl", "limited", "idle"),
      observation("/engine-source.jsonl", "limited", "idle"),
    ]);
    const reseated = store.conversationForPath("/reseat-source.jsonl")!;
    store.requestConversationReseat(reseated.id, "healthy");
    await recoverConversationDeliveries(provider(["/reseat-successor.jsonl"]), { async deliver() { return "delivered"; } }, store);

    const settled = store.conversation(reseated.id)!;
    expect(settled.migration?.phase).toBe("committed");
    expect(store.snapshot().migrationIntents[settled.migration!.intentId]).toMatchObject({ scope: "conversation", state: "complete" });
    /* One thread moved: engine auto-balance stays free to act. */
    const policy = store.autoBalancePolicy("codex");
    expect(policy.cooldownUntil).toBeNull();
    expect(policy.lastOutcome).toBeNull();

    expect(store.conversationForPath("/engine-source.jsonl")?.migration).toBeNull();
  });
});

/* docs/design/delivery-progress-and-drain.md, rule (b): the coordinator drains
   and advances each conversation in its own lane, waits for a pass no longer
   than its budget, and shares successor creation through one leased permit. */
describe("per-conversation lanes in the account-migration coordinator", () => {
  const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("condition was not reached in time");
      await settle(5);
    }
  }
  function committedPair(store: AgentRegistry, names: [string, string]) {
    store.reconcileConversations(names.map((name) => observation(`/${name}.jsonl`, "a", "idle")));
    const conversations = names.map((name) => store.conversationForPath(`/${name}.jsonl`)!);
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: `lanes-${names.join("-")}`, expectedRevision: store.engineRouting("codex").revision });
    return conversations;
  }

  test("a held drain that never answers on one conversation leaves another's delivered within the pass budget, a later pass serves that conversation again, and the late answer adds no input", async () => {
    const store = registry();
    const [first, second] = committedPair(store, ["lane-hung", "lane-free"]);
    for (const conversation of [first!, second!]) {
      await advanceConversationMigration(conversation.id, store, provider([`${conversation.generations[0]!.path}.successor.jsonl`]));
    }
    store.holdDelivery(first!.id, "hung fixture", "lane-hung-1");
    store.holdDelivery(second!.id, "free fixture", "lane-free-1");
    let release: (() => void) | null = null;
    const delivered: string[] = [];
    const port = {
      async deliver({ clientMessageId }: { clientMessageId: string }) {
        delivered.push(clientMessageId);
        if (clientMessageId === "lane-hung-1") await new Promise<void>((resolve) => { release = resolve; });
        return "delivered" as const;
      },
    };

    const startedAt = performance.now();
    const pass = await Promise.race([
      recoverConversationDeliveries(provider([]), port, store, { passBudgetMs: 50 }).then(() => "returned"),
      settle(1_500).then(() => "still waiting"),
    ]);
    expect(pass).toBe("returned");
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect([...delivered].sort()).toEqual(["lane-free-1", "lane-hung-1"]);
    expect(store.pendingDeliveries(second!.id)).toEqual([]);

    /* A later pass skips the conversation whose lane still works. */
    store.holdDelivery(first!.id, "after the hung one", "lane-hung-2");
    await recoverConversationDeliveries(provider([]), port, store, { passBudgetMs: 50 });
    expect([...delivered].sort()).toEqual(["lane-free-1", "lane-hung-1"]);

    release!();
    await until(() => store.pendingDeliveries(first!.id).every((item) => item.clientMessageId !== "lane-hung-1"));
    await recoverConversationDeliveries(provider([]), port, store, { passBudgetMs: 50 });
    expect([...delivered].sort()).toEqual(["lane-free-1", "lane-hung-1", "lane-hung-2"]);
    expect(delivered.filter(key => key.startsWith("lane-hung"))).toEqual(["lane-hung-1", "lane-hung-2"]);
    expect(store.pendingDeliveries(first!.id)).toEqual([]);
  });

  test("a switching conversation whose provider never answers holds another switching conversation for at most one lease", async () => {
    const store = registry();
    const [hung, free] = committedPair(store, ["permit-hung", "permit-free"]);
    store.holdDelivery(hung!.id, "hung switch fixture", "permit-hung-1");
    store.holdDelivery(free!.id, "free switch fixture", "permit-free-1");
    const calls = { create: new Map<string, number>(), verify: new Map<string, number>(), publish: new Map<string, number>() };
    const count = (map: Map<string, number>, id: string) => map.set(id, (map.get(id) ?? 0) + 1);
    let releaseCreate: (() => void) | null = null;
    const switching: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        count(calls.create, input.conversationId);
        if (input.conversationId === hung!.id) await new Promise<void>((resolve) => { releaseCreate = resolve; });
        const next = `/${input.conversationId}-successor.jsonl`;
        return {
          operationId: input.operationId,
          nativeId: path.basename(next, ".jsonl"),
          path: next,
          continuityPaths: [],
          historyHash: `hash-${input.conversationId}`,
          host: { kind: "codex-app-server", identity: `host-${input.conversationId}`, epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
        };
      },
      async verify(receipt) { count(calls.verify, receipt.nativeId); },
      async publishHost(receipt) { count(calls.publish, receipt.nativeId); },
    };
    const delivered: string[] = [];
    const port = { async deliver({ clientMessageId }: { clientMessageId: string }) { delivered.push(clientMessageId); return "delivered" as const; } };

    const startedAt = performance.now();
    const pass = await Promise.race([
      recoverConversationDeliveries(switching, port, store, { passBudgetMs: 50, advancementLeaseMs: 50 }).then(() => "returned"),
      settle(1_500).then(() => "still waiting"),
    ]);
    expect(pass).toBe("returned");
    await until(() => delivered.includes("permit-free-1"));
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(store.conversation(free!.id)!.migration).toMatchObject({ phase: "committed" });
    expect(store.conversation(hung!.id)!.migration?.phase).not.toBe("committed");
    expect(delivered).toEqual(["permit-free-1"]);

    /* The late answer publishes once, commits once and delivers once. */
    // Discovery is ordered by durable key. Both providers must have entered
    // before releasing the held one, whichever conversation's key came first.
    await until(() => releaseCreate !== null);
    releaseCreate!();
    await until(() => delivered.includes("permit-hung-1"));
    await recoverConversationDeliveries(switching, port, store, { passBudgetMs: 50, advancementLeaseMs: 50 });
    expect(store.conversation(hung!.id)!.migration).toMatchObject({ phase: "committed" });
    expect(delivered.filter((key) => key === "permit-hung-1")).toHaveLength(1);
    expect(calls.create.get(hung!.id)).toBe(1);
    expect(calls.verify.get(`${hung!.id}-successor`)).toBe(1);
    expect(calls.publish.get(`${hung!.id}-successor`)).toBe(1);
  });

  test("advancements that end within the lease never overlap", async () => {
    const store = registry();
    const names = ["overlap-a", "overlap-b", "overlap-c"];
    store.reconcileConversations(names.map((name) => observation(`/${name}.jsonl`, "a", "idle")));
    store.commitMigrationIntent({ engine: "codex", targetId: "b", origin: "manual", requestId: "overlap", expectedRevision: store.engineRouting("codex").revision });
    let running = 0;
    let most = 0;
    const counted: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        running += 1;
        most = Math.max(most, running);
        await settle(15);
        running -= 1;
        const next = `/${input.conversationId}-overlap.jsonl`;
        return {
          operationId: input.operationId,
          nativeId: path.basename(next, ".jsonl"),
          path: next,
          continuityPaths: [],
          historyHash: `hash-${input.conversationId}`,
          host: { kind: "codex-app-server", identity: `host-${input.conversationId}`, epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
        };
      },
      async verify() {},
    };
    await recoverConversationDeliveries(counted, { async deliver() { return "delivered" as const; } }, store, { passBudgetMs: 2_000, advancementLeaseMs: 1_000 });
    for (const name of names) expect(store.conversationForPath(`/${name}.jsonl`)!.migration).toMatchObject({ phase: "committed" });
    expect(most).toBe(1);
  });

  test("repeated passes during an unanswered drain neither erase its stall nor mark progress, and its followers show their own wait", async () => {
    const store = registry();
    const [conversation] = committedPair(store, ["stall-acting", "stall-other"]);
    await advanceConversationMigration(conversation!.id, store, provider(["/stall-acting-successor.jsonl"]));
    const acting = store.holdDelivery(conversation!.id, "acting fixture", "stall-acting-1");
    const progress = new DeliveryProgressStore(null);
    let calls = 0;
    const port = createMigrationDeliveryPort({
      progress,
      structuredDelivery: async (request) => {
        calls += 1;
        progress.note(request.command!.operationId, request.runtimeConversationId!, { waitReason: "dispatching", nextWakeMs: null, kind: "send", originalKey: request.clientMessageId });
        progress.stalled(request.command!.operationId);
        return new Promise<never>(() => {});
      },
    });
    await recoverConversationDeliveries(provider([]), port, store, { passBudgetMs: 30 });
    const stalled = { ...progress.get(acting.command.operationId)! };
    expect(stalled.waitReason).toBe("dispatching");
    expect(typeof stalled.stalledSince).toBe("string");

    const follower = store.holdDelivery(conversation!.id, "follower fixture", "stall-acting-2");
    for (let pass = 0; pass < 3; pass += 1) {
      await recoverConversationDeliveries(provider([]), port, store, { passBudgetMs: 30 });
    }
    expect(calls).toBe(1);
    expect(progress.get(acting.command.operationId)).toMatchObject({
      waitReason: "dispatching",
      stalledSince: stalled.stalledSince,
      lastProgressAt: stalled.lastProgressAt,
    });
    expect(progress.get(follower.command.operationId)).toMatchObject({ waitReason: "conversation-busy", terminal: null, originalKey: "stall-acting-2" });
  });
});

test("a target the caller no longer authorizes is neither created nor published", async () => {
  for (const refuseAt of ["create", "publish"] as const) {
    const store = registry();
    const source = `/source-authorize-${refuseAt}.jsonl`;
    store.reconcileConversations([observation(source, "a", "idle")]);
    const conversation = store.conversationForPath(source)!;
    store.requestConversationReseat(conversation.id, "b");
    const calls: string[] = [];
    const cleaned: string[] = [];
    let asked = 0;
    const successorProvider: SuccessorProviderPort = {
      virtualSource: true,
      async create(input) {
        calls.push("create");
        return {
          operationId: input.operationId,
          nativeId: "successor-b",
          path: "/successor-b.jsonl",
          continuityPaths: [],
          historyHash: "successor-b",
          host: { kind: "codex-app-server", identity: "successor-b", epoch: 1, verifiedAt: "2026-07-19T12:00:00.000Z" },
        };
      },
      async verify() { calls.push("verify"); },
      async publishHost() { calls.push("publish"); },
      async cleanup(receipt) { cleaned.push(receipt.nativeId); },
    };

    const settled = await advanceConversationMigration(conversation.id, store, successorProvider, {
      authorizeTarget: () => {
        asked += 1;
        if (refuseAt === "create" || asked === 2) throw new Error("target account is no longer allowed on this project");
      },
    });

    expect(calls).toEqual(refuseAt === "create" ? [] : ["create", "verify"]);
    expect(cleaned).toEqual(refuseAt === "create" ? [] : ["successor-b"]);
    expect(settled.migration).toMatchObject({
      phase: "failed-recoverable",
      targetId: "b",
      errorCode: "target-account-unavailable",
      error: "target account is no longer allowed on this project; the conversation stays on its account",
    });
    expect(settled.generations).toHaveLength(1);
    expect(settled.generations.at(-1)?.accountId).toBe("a");
  }
});


test("parallel B: the normal drain delivers a hostless reclaimed first send after restart", async () => {
  const store = registry();
  const conversation = store.ensureConversation("claude", "/sessions/parallel-fork.jsonl", null);
  const held = store.holdDelivery(conversation.id, "Explain the new failure", "parallel-first-send", "text", [], null,
    { origin: { kind: "operator" } }, { recoveryIntent: "reclaimed-host" });
  expect(held).toMatchObject({ state: "assigned", attempts: 0, recoveryIntent: "reclaimed-host" });
  const restarted = new AgentRegistry(store.filename);
  const sends: string[] = [];
  const port = { deliver: async ({ delivery }: { delivery: typeof held }) => {
    sends.push(delivery.command.operationId);
    expect(delivery.text).toBe("Explain the new failure");
    return "delivered" as const;
  } };
  await recoverConversationDeliveries({} as SuccessorProviderPort, port, restarted);
  expect(sends).toEqual([held.command.operationId]);
  expect(restarted.pendingDeliveries(conversation.id)).toEqual([]);
  await recoverConversationDeliveries({} as SuccessorProviderPort, port, restarted);
  expect(sends).toHaveLength(1);
});
