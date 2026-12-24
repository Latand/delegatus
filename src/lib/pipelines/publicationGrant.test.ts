import { expect, test, tickPipelines, savePipelines, rawPatchPipeline } from "./engine.fixture";
import { current, fixture, isolatePublicationGit } from "./publicationRecovery.fixture";
import { publicationChallenge } from "./publicationGrant";
import { publishPipelineBranch } from "./git";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { internalServiceHeaders } from "@/lib/agent/operatorAuthority";
import { PATCH } from "@/app/api/pipelines/[id]/route";

isolatePublicationGit();

test.each(["ordinary", "owner", "revoked", "during", "refused again"] as const)("publication deadline recovery (%s)", async mode => {
  const f = await fixture(undefined, undefined, mode === "ordinary" ? undefined : true);
  try {
    const sha = await f.commit("Accepted change");
    const { ports } = f.h;
    ports.now = () => "2026-11-06T10:00:00.000Z";
    let pushes = 0;
    let revokeOnRead = false;
    ports.exec = async (command, args, ...rest) => {
      if (command === "git" && args[0] === "push" && (++pushes === 1 || mode === "refused again" && pushes === 2)) {
        return { code: 75, stdout: "", stderr: "pre-push: touched tests\ntouched-tests: no verdict: head: test run exceeded its 15 minute budget; 58 of 70 files completed; nothing was judged\npre-push: touched tests: failed (75)" };
      }
      const result = await f.execute(command, args, ...rest);
      if (revokeOnRead && args[0] === "ls-remote") {
        revokeOnRead = false;
        const running = current();
        expect(running.delivery!.operation!.state).toBe("running");
        running.srcConversationId = "replacement";
        savePipelines([running]);
      }
      return result;
    };
    await f.finish();
    const failed = current();
    const operation = failed.delivery!.operation!;
    expect(operation.result?.failure?.code).toBe(75);
    expect(operation.origin).toEqual({ source: "automatic-recovery", decisionId: null });
    expect(pushes).toBe(1);
    ports.now = () => "2026-11-06T10:02:00.000Z";
    await tickPipelines([], ports);
    if (mode === "ordinary") {
      expect(current().delivery!.operation!.origin).toEqual(operation.origin);
    } else {
      expect(current().state, current().stateDetail ?? "").toBe("needs_decision");
      expect(current().publicationRecovery?.[sha]?.history[0]).toMatchObject({ retryAt: null, origin: operation.origin });
      expect((await publishPipelineBranch(current(), ports.exec, { acceptedSha: sha })).ok).toBe(false);
      expect(current().delivery!.operation!.id).toBe(operation.id);
      expect(pushes).toBe(1);
      const lane = current();
      lane.srcConversationId = "creator";
      savePipelines([lane]);
      const actor = { kind: "agent" as const, conversationId: "creator", role: null };
      const request = { action: "publish" as const, acceptedSha: sha, publicationRetryChallenge: publicationChallenge(lane) };
      expect(request.publicationRetryChallenge).toBeTruthy();
      expect((await rawPatchPipeline(lane.id, request, ports, { ...actor, conversationId: "other" })).status).toBe(403);
      expect((await rawPatchPipeline(lane.id, { action: "publish" }, ports, actor)).status).toBe(409);
      expect((await rawPatchPipeline(lane.id, { ...request, acceptedSha: sha.slice(0, 10) }, ports, actor)).status).toBe(409);
      const changed = structuredClone(lane);
      changed.runs[0]!.attempts[0]!.n++;
      expect((await rawPatchPipeline(lane.id, { ...request, publicationRetryChallenge: publicationChallenge(changed) }, ports, actor)).status).toBe(409);
      changed.runs[0]!.attempts[0]!.n--;
      changed.delivery!.target.branch += "-other";
      expect((await rawPatchPipeline(lane.id, { ...request, publicationRetryChallenge: publicationChallenge(changed) }, ports, actor)).status).toBe(409);
      const reserved = await rawPatchPipeline(lane.id, request, ports, actor);
      expect(reserved.error).toBeUndefined();
      const pending = current();
      expect(publicationChallenge(pending)).toBeUndefined();
      const decisionId = pending.delivery!.operation!.id;
      expect(pending.delivery!.operation).toMatchObject({ state: "pending", origin: { source: "owner-action", actor, decisionId, retry: { after: operation.id } } });
      expect((await rawPatchPipeline(lane.id, request, ports, actor)).status).toBe(409);
      if (mode === "revoked") {
        pending.srcConversationId = "replacement";
        savePipelines([pending]);
      }
      revokeOnRead = mode === "during";
      const result = await publishPipelineBranch(pending, ports.exec, { acceptedSha: sha });
      if (mode === "refused again") {
        expect(result.ok).toBe(false);
        ports.now = () => "2026-11-06T11:00:00.000Z";
        await tickPipelines([], ports);
        expect(pushes).toBe(2);
        expect(current().state).toBe("needs_decision");
        expect((await rawPatchPipeline(lane.id, request, ports, actor)).status).toBe(409);
        const fresh = { ...request, publicationRetryChallenge: publicationChallenge(current()) };
        expect((await rawPatchPipeline(lane.id, fresh, ports, actor)).error).toBeUndefined();
        expect((await publishPipelineBranch(current(), ports.exec, { acceptedSha: sha })).ok).toBe(true);
        expect(pushes).toBe(3);
        return;
      }
      if (mode === "revoked" || mode === "during") {
        expect(revokeOnRead).toBe(false);
        expect(result.ok).toBe(false);
        expect(pushes).toBe(1);
        expect(current().delivery!.operation!.state).toBe("settled");
        expect(publicationChallenge(current())).not.toBe(request.publicationRetryChallenge);
        return;
      }
      expect(result.ok).toBe(true);
      expect(current().delivery!.operation).toMatchObject({ reservationId: decisionId, origin: pending.delivery!.operation!.origin });
      expect(publicationChallenge(current())).toBeUndefined();
      expect((await rawPatchPipeline(lane.id, request, ports, actor)).status).toBe(409);
    }
    expect(pushes).toBe(2);
    expect(await f.git(f.remote, "rev-parse", failed.delivery!.target.branch)).toBe(sha);
  } finally { f.close(); }
}, 30_000);

test("a held retry stays held for an admitted caller without a capability or direct operator proof", async () => {
  const f = await fixture(undefined, undefined, true);
  try {
    const sha = await f.commit("Accepted change");
    const { ports } = f.h;
    ports.now = () => "2026-11-06T10:00:00.000Z";
    let pushes = 0;
    ports.exec = async (command, args, ...rest) => {
      if (command !== "git" || args[0] !== "push") return f.execute(command, args, ...rest);
      pushes++;
      return { code: 75, stdout: "", stderr: "pre-push: touched tests\ntouched-tests: no verdict: head: test run exceeded its 15 minute budget; 58 of 70 files completed; nothing was judged\npre-push: touched tests: failed (75)" };
    };
    await f.finish();
    ports.now = () => "2026-11-06T10:02:00.000Z";
    await tickPipelines([], ports);
    const held = current();
    expect(held.publicationRetryGate?.after).toBe(held.delivery!.operation!.id);
    const publicationRetryChallenge = publicationChallenge(held);
    expect(publicationRetryChallenge).toBeTruthy();
    const publish = (headers: Record<string, string>) => PATCH(new NextRequest(`http://127.0.0.1/api/pipelines/${held.id}`, {
      method: "PATCH", headers: { host: "127.0.0.1", ...headers },
      body: JSON.stringify({ action: "publish", acceptedSha: sha, publicationRetryChallenge }),
    }), { params: Promise.resolve({ id: held.id }) });
    for (const headers of [{}, internalServiceHeaders("mcp")]) {
      expect((await publish(headers)).status).toBe(403);
      expect(current().publicationRetryGate).toEqual(held.publicationRetryGate);
      expect(current().delivery!.operation).toEqual(held.delivery!.operation);
    }
    const proven = await publish({ cookie: `llv_operator=${soloBrowserSession()}` });
    expect(proven.status, await proven.text()).toBe(200);
    expect(current().delivery!.operation).toMatchObject({ state: "pending", origin: { source: "owner-action", actor: { kind: "operator" } } });
    expect(pushes).toBe(1);
  } finally { f.close(); }
}, 30_000);
