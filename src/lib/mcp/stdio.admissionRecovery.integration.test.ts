import { afterAll, afterEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import path from "node:path";
import { Database } from "bun:sqlite";
import { call, causalFixture, cleanupStdioFixtures, downstream, removeDownstreamEvidence, sendArguments, spawnArguments } from "./stdio.fixture";

afterEach(cleanupStdioFixtures);
afterAll(cleanupStdioFixtures);

for (const { tool, idBearingError } of (["send_message", "spawn_agent"] as const)
  .flatMap((tool) => [false, true].map((idBearingError) => ({ tool, idBearingError })))) {
  test(`${tool}: ${idBearingError ? "ID-bearing error" : "incomplete successful JSON"} recovers admission before execution and across restart`, async () => {
    const fixture = await causalFixture("llv-1490-incomplete-");
    let host = await fixture.startHost();
    let mcp = await fixture.mcp();
    try {
      const answers = tool === "send_message"
        ? [{}, { ok: true }, { outcome: "delivered" }, { operationId: "op_incomplete" },
          { operationId: "op_incomplete", outcome: "delivered", receipt: { operationId: "op_other", status: "queued" } }]
        : [{}, { ok: true }, { state: "settled" }, { launchId: "launch_incomplete" },
          { launchId: "launch_incomplete", conversationId: "conversation_incomplete", state: "starting", initialMessage: "delivered" }];
      for (const [index, replacedAnswer] of (idBearingError ? [{}] : answers).entries()) {
        fixture.resetMarkers();
        fixture.control(idBearingError
          ? { admission: "hold-effect", mode: "hold", lateVerdict: { status: 503 } }
          : { admission: "hold-effect", replacedAnswer });
        const key = `incomplete-${index}`;
        const args = tool === "send_message" ? sendArguments(fixture, key) : spawnArguments(fixture, key);
        const before = fixture.effects().length;
        const original = call(mcp, tool, args);
        await fixture.marker("admitted");
        await fixture.marker("accepted");
        if (idBearingError) fixture.release();
        const result = await original;
        expect(fixture.effects()).toHaveLength(before);
        expect(result).toMatchObject({ ok: true, recovered: true, nextAction: "original-key-lookup" });
        expect(["accepted", "in-flight"]).toContain(String(result.outcome));
        const actual = JSON.parse(fixture.responses().at(-1)!.body);
        const ids = tool === "send_message"
          ? { operationId: actual.operationId }
          : { launchId: actual.launchId, conversationId: actual.conversationId };
        expect(result).toMatchObject(ids);
        expect(Object.values(ids).every((id) => typeof id === "string" && id.length > 0)).toBe(true);
        await mcp.close();
        mcp = await fixture.mcp();
        for (const recoveryOnly of [true, false]) {
          const replay = await call(mcp, tool, { ...args, recoveryOnly });
          expect(replay).toMatchObject({ ok: true, recovered: true, ...ids });
          expect(["accepted", "in-flight"]).toContain(String(replay.outcome));
        }
        expect(fixture.effects()).toHaveLength(before);
        fixture.execute();
        const deadline = Date.now() + 10_000;
        while (fixture.effects().length === before) {
          if (Date.now() > deadline) throw new Error("the admitted operation never executed");
          await Bun.sleep(5);
        }
        expect(fixture.effects()).toHaveLength(before + 1);
        expect(fixture.effects().at(-1)).toMatchObject(ids);
        await mcp.close();
        await host.kill();
        fixture.control({ mode: "respond" });
        host = await fixture.startHost();
        mcp = await fixture.mcp();
        for (const recoveryOnly of [true, false]) {
          const replay = await call(mcp, tool, { ...args, recoveryOnly });
          expect(replay).toMatchObject({ ok: true, ...ids });
          if (tool === "send_message") expect(replay).toMatchObject({ outcome: "settled", state: "delivered" });
        }
        expect(fixture.effects()).toHaveLength(before + 1);
        if (tool === "spawn_agent") {
          const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", key));
          expect(receipts).toHaveLength(1);
          expect(receipts[0]).toMatchObject(ids);
        } else {
          const deliveries = Object.values(fixture.registryFile().heldDeliveries).filter((delivery) => delivery.clientMessageId === downstream("send_message", key));
          expect(deliveries).toHaveLength(1);
        }
      }
    } finally {
      await mcp.close();
      await host.stop();
    }
  }, 120_000);
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  test(`${tool}: constructed downstream keys cannot alias another caller and payload across restart`, async () => {
    const fixture = await causalFixture("llv-1490-key-collision-");
    let host = await fixture.startHost();
    let owner = await fixture.mcp();
    let other = await fixture.mcp({ caller: "other" });
    try {
      fixture.control({ mode: "respond" });
      const longKey = "collision-original-key-".repeat(20);
      const oldGenerated = tool === "send_message"
        ? `mcp_send_${crypto.createHash("sha256").update(longKey).digest("hex").slice(0, 32)}`
        : `mcp_${crypto.createHash("sha256").update(longKey).digest("hex").slice(0, 24)}`;
      const argumentsFor = (key: string, payload: string) => tool === "send_message"
        ? sendArguments(fixture, key, { text: payload })
        : spawnArguments(fixture, key, { prompt: payload });
      const originalArgs = argumentsFor(longKey, "original payload");
      const first = await call(owner, tool, originalArgs);
      const id = tool === "send_message" ? "operationId" : "launchId";
      expect(first.ok).toBe(true);
      const attempts: { args: Record<string, unknown>; result: Record<string, unknown> }[] = [];
      for (const key of [oldGenerated, downstream(tool, longKey)]) {
        const args = argumentsFor(key, `different payload ${key}`);
        const result = await call(other, tool, args);
        expect(result.ok).toBe(true);
        expect(result[id]).not.toBe(first[id]);
        expect(JSON.stringify(result)).not.toContain(String(first[id]));
        attempts.push({ args, result });
      }
      expect(fixture.effects()).toHaveLength(3);
      await owner.close();
      await other.close();
      await host.kill();
      host = await fixture.startHost();
      owner = await fixture.mcp();
      other = await fixture.mcp({ caller: "other" });
      for (const { args, result } of attempts) {
        for (const recoveryOnly of [true, false]) {
          const recovered = await call(other, tool, { ...args, recoveryOnly });
          expect(recovered).toMatchObject({ ok: true, [id]: result[id] });
          expect(JSON.stringify(recovered)).not.toContain(String(first[id]));
        }
      }
      expect(await call(owner, tool, { ...originalArgs, recoveryOnly: true })).toMatchObject({ ok: true, [id]: first[id] });
      expect(fixture.effects()).toHaveLength(3);
      expect(fixture.responses()).toHaveLength(3);
    } finally {
      await owner.close();
      await other.close();
      await host.stop();
    }
  }, 40_000);
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  for (const loss of ["timeout", "reset"] as const) {
    test(`${tool}: terminal recovery survives a delayed ${loss}, missing downstream evidence and restart`, async () => {
      const fixture = await causalFixture("llv-1490-terminal-loss-");
      let host = await fixture.startHost();
      let original = await fixture.mcp();
      const observer = await fixture.mcp();
      try {
        fixture.control({ mode: "hold", lateUnreadableStatus: 408, settleWriter: true });
        const args = tool === "send_message" ? sendArguments(fixture, "terminal-loss") : spawnArguments(fixture, "terminal-loss");
        const held = call(original, tool, args);
        await fixture.marker("accepted");
        const recovered = await call(observer, tool, { ...args, recoveryOnly: true });
        const effect = fixture.effects()[0]!;
        const ids = tool === "send_message"
          ? { operationId: effect.operationId }
          : { launchId: effect.launchId, conversationId: effect.conversationId };
        expect(recovered).toMatchObject({ ok: true, outcome: "settled", ...ids });
        // Remove only the fixture operation evidence. Caller authority and the
        // readable MCP receipt remain intact, as in the independent probe.
        removeDownstreamEvidence(fixture, tool, effect);
        if (loss === "reset") await host.kill();
        else fixture.release();
        expect(await held).toMatchObject(loss === "reset"
          ? { ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } }
          : { ok: true, outcome: "settled", ...ids });
        expect(fixture.effects()).toHaveLength(1);
        await original.close();
        if (loss !== "reset") await host.kill();
        fixture.control({ mode: "respond" });
        host = await fixture.startHost();
        original = await fixture.mcp();
        for (const recoveryOnly of [true, false]) expect(await call(original, tool, { ...args, recoveryOnly })).toMatchObject({ ok: true, outcome: "settled", ...ids });
        expect(fixture.effects()).toHaveLength(1);
        expect(fixture.responses()).toHaveLength(1);
      } finally {
        await original.close();
        await observer.close();
        await host.stop();
      }
    }, 40_000);
  }
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  test(`${tool}: a persisted colliding key never discloses contradictory downstream evidence`, async () => {
    const fixture = await causalFixture("llv-1490-persisted-collision-");
    let host = await fixture.startHost();
    const owner = await fixture.mcp();
    let other = await fixture.mcp({ caller: "other" });
    try {
      const makeArgs = (key: string, payload: string) => tool === "send_message"
        ? sendArguments(fixture, key, { text: payload }) : spawnArguments(fixture, key, { prompt: payload });
      const first = await call(owner, tool, makeArgs("persisted-original", "first payload"));
      expect(first.ok).toBe(true);
      fixture.control({ mode: "hold-before" });
      const args = makeArgs("persisted-other", "another payload");
      const pending = call(other, tool, args);
      await fixture.marker("reached");
      await host.kill();
      expect(await pending).toMatchObject({ ok: false, code: "outcome_unknown" });
      await other.close();
      // Model an open claim written by the old passthrough/hash mapping.
      // Its authenticated caller and argument digest remain those of B.
      const database = new Database(path.join(fixture.state, "mcp-receipts.sqlite"), { strict: true });
      const readBinding = (key: string) => JSON.parse((database.query("SELECT binding_json FROM mcp_receipts WHERE receipt_key = ?").get(`${tool}:${key}`) as { binding_json: string }).binding_json);
      const oldKey = readBinding("persisted-original").downstreamKey;
      const binding = readBinding("persisted-other");
      binding.downstreamKey = oldKey;
      database.query("UPDATE mcp_receipts SET binding_json = ? WHERE receipt_key = ?").run(JSON.stringify(binding), `${tool}:persisted-other`);
      database.close();
      fixture.control({ mode: "respond" });
      host = await fixture.startHost();
      other = await fixture.mcp({ caller: "other" });
      for (const recoveryOnly of [true, false]) {
        const result = await call(other, tool, { ...args, recoveryOnly });
        expect(result).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: tool === "spawn_agent" ? "correct-request" : "original-key-lookup" } });
        const id = tool === "send_message" ? first.operationId : first.launchId;
        expect(JSON.stringify(result)).not.toContain(String(id));
      }
      expect(fixture.effects()).toHaveLength(1);
      expect(fixture.responses()).toHaveLength(1);
      const reopened = new Database(path.join(fixture.state, "mcp-receipts.sqlite"), { strict: true });
      const row = reopened.query("SELECT binding_json, result_json FROM mcp_receipts WHERE receipt_key = ?").get(`${tool}:persisted-other`) as { binding_json: string; result_json: string | null };
      expect(JSON.parse(row.binding_json).downstreamKey).toBe(oldKey);
      expect(row.result_json).toBeNull();
      reopened.close();
    } finally {
      await owner.close();
      await other.close();
      await host.stop();
    }
  }, 40_000);
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  test(`${tool}: queued ordinary replay and terminal recovery both survive downstream loss and process restart`, async () => {
    const fixture = await causalFixture("llv-1490-accepted-terminal-");
    let host = await fixture.startHost();
    let mcp = await fixture.mcp();
    try {
      fixture.control({ mode: "respond", admission: "hold-effect", settleWriter: true });
      const args = tool === "send_message" ? sendArguments(fixture, "accepted-terminal") : spawnArguments(fixture, "accepted-terminal");
      const accepted = await call(mcp, tool, args);
      expect(accepted.ok).toBe(true);
      expect(accepted.settled).not.toBe(true);
      expect(fixture.effects()).toHaveLength(0);
      fixture.execute();
      // Poll the durable settlement barrier, not a widened delay: the effect
      // and its terminal record are both required before the recovery read.
      const deadline = Date.now() + 10_000;
      while (true) {
        const file = fixture.registryFile();
        const terminal = tool === "send_message"
          ? Object.values(file.heldDeliveries).some((delivery) => delivery.state === "delivered")
          : Object.values(file.receipts).some((receipt) => receipt.launchId === accepted.launchId && receipt.state === "completed");
        if (terminal) break;
        if (Date.now() > deadline) throw new Error(`terminal effect barrier never reached: ${JSON.stringify({ accepted, effects: fixture.effects(), receipts: Object.values(file.receipts).map(({ launchId, state }) => ({ launchId, state })) })}`);
        await Bun.sleep(5);
      }
      expect(fixture.effects()).toHaveLength(1);
      const terminal = await call(mcp, tool, { ...args, recoveryOnly: true });
      const effect = fixture.effects()[0]!;
      const ids = tool === "send_message" ? { operationId: effect.operationId }
        : { launchId: effect.launchId, conversationId: effect.conversationId };
      expect(terminal).toMatchObject({ ok: true, outcome: "settled", ...ids });
      const disposition = tool === "send_message" ? { state: terminal.state, resend: terminal.resend, duplicateRisk: terminal.duplicateRisk }
        : { state: terminal.state, launched: terminal.launched };
      expect(await call(mcp, tool, args)).toEqual({ ...(tool === "spawn_agent" ? terminal : accepted), replayed: true });
      await mcp.close();
      await host.kill();
      removeDownstreamEvidence(fixture, tool, effect);
      fixture.control({ mode: "respond" });
      host = await fixture.startHost();
      mcp = await fixture.mcp();
      expect(await call(mcp, tool, { ...args, recoveryOnly: true })).toMatchObject({
        ok: true, outcome: "settled", evidence: "mcp-receipt", ...ids, ...disposition,
      });
      expect(await call(mcp, tool, args)).toEqual({ ...(tool === "spawn_agent" ? terminal : accepted), replayed: true });
      expect(fixture.effects()).toHaveLength(1);
      expect(fixture.responses()).toHaveLength(1);
    } finally {
      await mcp.close();
      await host.stop();
    }
  }, 40_000);
}

/* A native Claude-shaped parent writes its own kernel-bound record and runs
   the packaged stdio server. No installed CLI or external session is used. */
