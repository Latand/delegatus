import { expect, test, fs, os, path, tickPipelines, savePipelines, rawPatchPipeline } from "./engine.fixture";
import { current, fixture, isolatePublicationGit } from "./publicationRecovery.fixture";
import { realExec } from "@/lib/workflows/provision";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { SpawnAdmissionSnapshotRefused } from "./controllerSnapshot";
import { RuntimeJournal } from "@/runtime-host/journal";
import { RuntimeHost } from "@/runtime-host/host";
import { serveRuntimeHost } from "@/runtime-host/socket";
import { once } from "node:events";
import { defaultPipelinePorts, settlePendingStageGit, type PipelineSpawnReceipt } from "./engine";
import { retainedPublicationRepairRef } from "./publicationRepairRollback";

isolatePublicationGit();

test.each(["checkpoint", "ref before checkpoint", "second commit", "commit after expiry", "message failed",
  "missing receipt", "not a descendant", "dirty", "dirty after pin"] as const)(
  "repair expiry preserves only a clean producer commit for the exact publication (%s)", async shape => {
    const f = await fixture();
    try {
      let sends = 0;
      f.h.ports.resumeSeveredTurn = async () => { sends++; return true; };
      const accepted = await f.commit("implementation");
      f.refuse();
      await f.finish();
      const original = current().runs[0]!.attempts[0]!;
      const repair = original.publicationRepair!;
      expect(repair.requestedAt).toBeDefined();
      let repaired = await f.commit("repair before check admission");
      const ref = retainedPublicationRepairRef(current().id, repaired);
      if (shape === "missing receipt") fs.unlinkSync(path.join(stageGitReceiptDirectory(original.launchId!), "commits", repaired));
      if (shape === "not a descendant") {
        await f.agentGit(f.lane(), "reset", "--hard", `${accepted}^`);
        repaired = await f.commit("repair without the accepted work");
      }
      if (shape === "dirty" || shape === "commit after expiry") fs.writeFileSync(path.join(f.lane(), "file.txt"), "uncommitted work\n");
      const checks = path.join(f.root, "checked-heads");
      fs.writeFileSync(path.join(f.hooks, "pre-push"), [
        "#!/bin/sh", "read local_ref local_sha remote_ref remote_sha",
        'test "$LLV_GATE_PUSH_HEAD" = "$local_sha" || exit 1',
        `printf '%s\\n' "$local_sha" >> ${JSON.stringify(checks)}`, "",
      ].join("\n"), { mode: 0o700 });
      f.h.setConversationActive(true);
      f.h.ports.publicationRepairProducerState = async () => "active";
      f.h.durableTurns.set(original.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(f.h.ports.now()) });
      if (shape === "message failed") {
        f.h.ports.stageRepairDelivery = async () => ({ operationId: "repair-ask", state: "failed", safeToReplace: true });
      } else f.h.advanceWallClock(26 * 60_000);
      const now = f.h.ports.now();
      const restart = (until: "ref written" | "producer active" | "producer idle") => realExec(process.execPath, ["-e", `
        const { defaultPipelinePorts, settlePendingStageGit, tickPipelines } = await import("./src/lib/pipelines/engine");
        const { realExec } = await import("./src/lib/workflows/provision");
        const ports = { ...defaultPipelinePorts(), now: () => ${JSON.stringify(now)}, scheduleTick: () => {},
          structuredDeliveryPublication: () => "ready", drainHold: () => null, cpuAdmissionReconcile: () => {},
          conversationAgentActive: async () => ${until !== "producer idle"}, publicationRepairProducerGone: async () => false,
          publicationRepairProducerState: async () => ${JSON.stringify(until === "producer idle" ? "idle" : "active")},
          conversationDeliveryOutstanding: () => false, durableTurnEvidence: async () => null,
          resumeSeveredTurn: async () => { throw new Error("unexpected repair redelivery"); },
          spawnAgent: async () => { throw new Error("unexpected stage launch"); },
          exec: async (...args) => {
            const result = await realExec(...args);
            if (${until === "ref written"} && args[0] === "git" && args[1][0] === "update-ref"
              && args[1].includes(${JSON.stringify(ref)}) && result.code === 0) process.exit(0);
            return result;
          } };
        if (${until === "ref written"}) {
          await settlePendingStageGit(ports);
          throw new Error("no repair ref was written");
        }
        await tickPipelines([], ports);
      `], process.cwd(), { ...process.env }, { timeoutMs: 30_000 });
      if (shape === "ref before checkpoint") {
        const stopped = await restart("ref written");
        expect(stopped.code, stopped.stderr).toBe(0);
        expect(current().runs[0]!.attempts[0]!.publicationRepair?.retainedHead).toBeUndefined();
      } else {
        await settlePendingStageGit(f.h.ports);
      }
      if (shape === "missing receipt" || shape === "not a descendant" || shape === "dirty") {
        // The producer still works; its answer is read once it lets go.
        expect(current().state).toBe("running");
        expect((await f.execute("git", ["show-ref", "--verify", "--quiet", ref], f.lane())).code).toBe(1);
        const refused = await restart("producer idle");
        expect(refused.code, refused.stderr).toBe(0);
        const result = current(), saved = result.runs[0]!.attempts[0]!.publicationRepair!;
        expect(result.state).toBe("needs_decision");
        expect(result.lastPassedCommit).toBe(accepted);
        expect(result.stateDetail).toContain(repaired);
        expect(saved).toMatchObject({ outcome: { status: "rejected", reason: expect.stringContaining(repaired) } });
        expect(saved.committedSha).toBeUndefined();
        expect(fs.existsSync(checks)).toBe(false);
        // Foreign work stays checked out; the producer's own is rolled back and keeps a ref.
        expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(shape === "dirty" ? accepted : repaired);
        if (shape === "dirty") expect(await f.git(f.lane(), "rev-parse", ref)).toBe(repaired);
        return;
      }
      if (shape === "commit after expiry") {
        expect(current().runs[0]!.attempts[0]!.publicationRepair?.outcome).toBeUndefined();
        expect(current().runs[0]!.attempts[0]!.publicationRepair?.retainedHead).toBeUndefined();
        // A controller that starts now leaves the open repair its permission.
        const started = await restart("producer active");
        expect(started.code, started.stderr).toBe(0);
        repaired = await f.commit("repair committed after the window");
        await settlePendingStageGit(f.h.ports);
      }
      const first = repaired;
      if (shape === "second commit") {
        expect(current().runs[0]!.attempts[0]!.publicationRepair?.retainedHead).toBe(repaired);
        repaired = await f.commit("repair corrected by its check");
        await settlePendingStageGit(f.h.ports);
      }
      const waiting = current();
      expect(waiting.state).toBe("running");
      expect(waiting.lastPassedCommit).toBe(accepted);
      expect(waiting.runs[0]!.attempts[0]!.publicationRepair?.outcome).toBeUndefined();
      for (const sha of [first, repaired]) {
        expect(await f.git(f.lane(), "rev-parse", retainedPublicationRepairRef(waiting.id, sha))).toBe(sha);
      }
      expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(repaired);
      expect(fs.existsSync(checks)).toBe(false);
      if (shape === "dirty after pin") fs.writeFileSync(path.join(f.lane(), "file.txt"), "later edit\n");
      const resumed = await restart("producer idle");
      expect(resumed.code, resumed.stderr).toBe(0);
      const result = current();
      const saved = result.runs[0]!.attempts[0]!.publicationRepair!;
      expect(saved.retainedHead).toBe(repaired);
      expect(result.runs[0]!.attempts).toHaveLength(1);
      expect(sends).toBe(1);
      if (shape === "dirty after pin") {
        expect(result.state).toBe("needs_decision");
        expect(result.stateDetail).toContain(repaired);
        expect(result.lastPassedCommit).toBe(accepted);
        expect(saved.committedSha).toBeUndefined();
        expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe("later edit\n");
        expect(fs.existsSync(checks)).toBe(false);
        return;
      }
      expect(saved).toMatchObject({ committedSha: repaired, outcome: { status: "accepted" }, republishQueued: true });
      expect(saved.rollback).toBeUndefined();
      expect(result.delivery?.operation).toMatchObject({ sha: repaired, state: "settled",
        result: { ok: true, remote: "published", sha: repaired } });
      expect(await f.git(f.remote, "rev-parse", result.delivery!.target.branch)).toBe(repaired);
      await settlePendingStageGit(f.h.ports);
      expect(fs.readFileSync(checks, "utf8").trim().split("\n")).toEqual([repaired]);
      // The turn is over, and so is the producer's permission to commit.
      const late = await f.commit("after settlement").then(() => "committed", (error: Error) => error.message);
      expect(late).toContain("binding is retired");
    } finally { f.close(); }
  });

test.each(["descendant", "descendant with uncommitted work", "uncommitted", "metadata rewrite", "controller commit after restart",
  "reset and recommit", "content amend", "commit without a receipt", "uncommitted work on a reset head",
  "foreign commit after restart", "foreign commit with the settlement subject after restart",
  "foreign commit during settlement", "foreign commit under the settlement commit"] as const)(
  "a repair answered in time publishes only this turn's additions to the accepted commit (%s)", async shape => {
    const f = await fixture();
    try {
      let sends = 0, text = "";
      f.h.ports.resumeSeveredTurn = async input => { sends++; text = input.text; return true; };
      const accepted = await f.commit("implementation");
      f.refuse();
      await f.finish();
      const original = current().runs[0]!.attempts[0]!;
      const commits = path.join(stageGitReceiptDirectory(original.launchId!), "commits");
      expect(text).toContain(`Commit only on top of ${accepted.slice(0, 8)}`);
      const foreign = async () => {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "somebody else\n");
        const subject = shape.includes("settlement subject") ? `pipeline(${current().id}): complete build` : "foreign";
        const made = await f.execute("git", ["-c", "core.hooksPath=", "commit", "-am", subject], f.lane());
        expect(made.code, made.stderr).toBe(0);
        return f.git(f.lane(), "rev-parse", "HEAD");
      };
      const write = (value: string) => fs.writeFileSync(path.join(f.lane(), "file.txt"), `${value}\n`);
      let head: string | null = null;
      if (shape.startsWith("descendant")) head = await f.commit("repair");
      if (shape === "metadata rewrite") await f.agentGit(f.lane(), "commit", "--amend", "-m", "safe subject");
      if (shape === "content amend") { write("amended"); await f.agentGit(f.lane(), "commit", "-a", "--amend", "-m", "amended"); }
      if (shape.includes("reset")) {
        await f.agentGit(f.lane(), "reset", "--hard", `${accepted}^`);
        await f.commit("repair without the accepted work");
      }
      if (shape === "commit without a receipt") await foreign();
      if (shape.includes("uncommitted") || shape === "controller commit after restart") write("uncommitted repair");
      head ??= await f.git(f.lane(), "rev-parse", "HEAD");
      const own = ["metadata rewrite", "content amend", "reset and recommit", "uncommitted work on a reset head"].includes(shape);
      if (own) expect(fs.existsSync(path.join(commits, head))).toBe(true);
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      f.h.advanceWallClock(60_000);
      const ts = Date.parse(f.h.ports.now());
      f.h.durableTurns.set(original.agentPath!, { turn: "terminal", message: { text: "repaired", ts }, lastRecordAt: ts });
      f.h.setConversationActive(false);
      f.h.ports.publicationRepairProducerState = async () => "idle";
      f.h.ports.conversationTurnInterrupted = async () => "idle";
      f.h.ports.stageRepairDelivery = async () => ({ operationId: "repair-ask", state: "delivered", safeToReplace: false });
      if (shape.endsWith("after restart")) {
        // The controller stopped after it saved the commit intent.
        const stored = current(), repair = stored.runs[0]!.attempts[0]!.publicationRepair!;
        Object.assign(repair, { outcome: { status: "accepted" }, settledAt: f.h.ports.now(), commitStartedHead: accepted });
        savePipelines([stored]);
        if (shape.startsWith("foreign")) head = await foreign();
        else {
          const { commitPipelineStage } = await import("./git");
          const made = await commitPipelineStage(current(), "build", true, f.h.ports.exec);
          expect(made.ok).toBe(true);
        }
      }
      const under = shape === "foreign commit under the settlement commit";
      if (under) fs.writeFileSync(path.join(f.lane(), "repair.txt"), "uncommitted repair\n");
      if (shape === "foreign commit during settlement" || under) {
        const execute = f.h.ports.exec;
        let moved = false;
        f.h.ports.exec = async (...args) => {
          const intent = current().runs[0]!.attempts[0]!.publicationRepair?.commitStartedHead;
          if (!moved && intent) { moved = true; head = await foreign(); }
          return execute(...args);
        };
      }
      for (let pass = 0; pass < 4; pass++) await tickPipelines([], f.h.ports);
      const result = current(), saved = result.runs[0]!.attempts[0]!.publicationRepair!;
      const remote = (await f.git(f.repo, "ls-remote", "--heads", "origin", result.delivery!.target.branch)).split(/\s+/)[0];
      const tip = await f.git(f.lane(), "rev-parse", "HEAD");
      expect(sends).toBe(1);
      if (under) {
        // The controller's own commit does not vouch for the one below it.
        expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(head);
        head = tip;
      }
      if (["descendant", "descendant with uncommitted work", "uncommitted", "metadata rewrite", "controller commit after restart"].includes(shape)) {
        expect(saved.outcome, result.stateDetail ?? "").toEqual({ status: "accepted" });
        expect(saved.committedSha).toBe(tip);
        expect(result.publishedCommit).toBe(tip);
        expect(remote).toBe(tip);
        const controller = shape.includes("uncommitted") || shape.startsWith("controller");
        expect(await f.git(f.lane(), "rev-parse", controller ? "HEAD^" : "HEAD")).toBe(head);
        expect(await f.git(f.lane(), "status", "--porcelain")).toBe("");
        return;
      }
      expect(result.state).toBe("needs_decision");
      // Automatic recovery may record a fresh attempt; it parks before a launch.
      expect(f.h.spawnInputs).toHaveLength(1);
      expect(result.runs[0]!.attempts.slice(1).every(attempt => attempt.launchId === null)).toBe(true);
      expect(result.lastPassedCommit).toBe(accepted);
      expect(result.publishedCommit).toBeNull();
      expect(remote).toBe("");
      expect(saved.committedSha).toBeUndefined();
      expect(saved.outcome).toMatchObject({ status: "rejected", reason: expect.stringContaining(head) });
      expect(result.stateDetail).toContain(head);
      expect(tip).toBe(head);
      for (const sha of [head, accepted]) expect(await f.git(f.lane(), "rev-parse", retainedPublicationRepairRef(result.id, sha))).toBe(sha);
      if (shape === "uncommitted work on a reset head") expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe("uncommitted repair\n");
    } finally { f.close(); }
  });

test.each([
  ["commit-msg", "in one pass"], ["commit-msg", "restarted after its commit"],
  ["prepare-commit-msg", "in one pass"], ["prepare-commit-msg", "restarted after its commit"],
] as const)("a %s hook that rewrites the subject does not refuse the controller's repair commit (%s)", async (hook, shape) => {
  const f = await fixture();
  try {
    f.h.ports.resumeSeveredTurn = async () => true;
    fs.writeFileSync(path.join(f.hooks, hook), '#!/bin/sh\nsed -i "1s/^/PROJ-1 /" "$1"\n', { mode: 0o700 });
    const accepted = await f.commit("implementation");
    f.refuse();
    await f.finish();
    expect(current().runs[0]!.attempts[0]!.publicationRepair?.requestedAt).toBeDefined();
    fs.writeFileSync(path.join(f.lane(), "file.txt"), "uncommitted repair\n");
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    f.h.advanceWallClock(60_000);
    if (shape === "restarted after its commit") {
      const stopped = await repairController(f, "commit", undefined, true);
      expect(stopped.code, stopped.stderr).toBe(0);
      const checkpoint = current().runs[0]!.attempts[0]!.publicationRepair!;
      expect(checkpoint.commitStartedHead).toBe(accepted);
      expect(checkpoint.committedSha).toBeUndefined();
      expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(accepted);
    }
    const settled = await repairController(f, null, undefined, true);
    expect(settled.code, settled.stderr).toBe(0);
    const result = current(), saved = result.runs[0]!.attempts[0]!.publicationRepair!;
    const tip = await f.git(f.lane(), "rev-parse", "HEAD");
    expect(await f.git(f.lane(), "log", "-1", "--format=%s")).toBe(`PROJ-1 pipeline(${result.id}): complete build`);
    expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(accepted);
    expect(await f.git(f.lane(), "show", "HEAD:file.txt")).toBe("uncommitted repair");
    expect(saved.outcome, result.stateDetail ?? "").toEqual({ status: "accepted" });
    expect(saved.committedSha).toBe(tip);
    expect(result.publishedCommit).toBe(tip);
    expect(await f.git(f.remote, "rev-parse", result.delivery!.target.branch)).toBe(tip);
  } finally { f.close(); }
});

test("a producer whose worktree another launch owns is asked to leave its repair uncommitted", async () => {
  const f = await fixture();
  try {
    let text = "";
    f.h.ports.resumeSeveredTurn = async input => { text = input.text; return true; };
    await f.commit("implementation");
    f.refuse();
    const gitDirectory = await f.git(f.lane(), "rev-parse", "--absolute-git-dir");
    const publish = f.h.ports.exec;
    f.h.ports.exec = async (...args) => {
      const result = await publish(...args);
      if (args[0] === "git" && args[1][0] === "push") {
        fs.writeFileSync(path.join(gitDirectory, "delegatus-stage-owner"), stageGitReceiptDirectory("fixture-reviewer"));
      }
      return result;
    };
    await f.finish();
    expect(text).toContain("do not commit");
    expect(text).not.toContain("commit the repair first");
    fs.writeFileSync(path.join(f.lane(), "file.txt"), "repair\n");
    const refused = await f.agentGit(f.lane(), "commit", "-am", "repair").then(() => "committed", (error: Error) => error.message);
    expect(refused).toContain("stage Git guard");
  } finally { f.close(); }
});

test.each(["before admission", "after dispatch"] as const)(
  "a publication replacement reconciles a typed snapshot conflict %s on the same attempt", async fault => {
    const f = await fixture();
    try {
      f.h.ports.resumeSeveredTurn = async () => true;
      const accepted = await f.commit("implementation");
      f.refuse();
      await f.finish();
      f.h.advanceWallClock(21 * 60_000);
      await settlePendingStageGit(f.h.ports);
      expect(current().state).toBe("needs_decision");
      expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
      const spawn = f.h.ports.spawnAgent;
      const calls: string[] = [];
      const receipts: PipelineSpawnReceipt[] = [];
      let refusedBeforeRetry = 0;
      const revisedTask = "Recover stage publication!";
      f.h.setConversationActive(true);
      f.h.ports.spawnReceipt = launchId => receipts.find(receipt => receipt.launchId === launchId) ?? null;
      f.h.ports.spawnAgent = async (...args) => {
        calls.push(args[0].clientAttemptId);
        if (calls.length === 1 && fault === "before admission") {
          const revised = current();
          revised.task = revisedTask;
          savePipelines([revised]);
          throw new SpawnAdmissionSnapshotRefused();
        }
        refusedBeforeRetry = current().runs[0]!.attempts[1]!.snapshotLaunchRetry?.failures ?? 0;
        const result = await spawn(...args);
        receipts.push({ ...result, state: "completed", error: null });
        if (calls.length === 1) throw new StateSnapshotChangedError();
        return result;
      };
      for (let pass = 0; pass < 3; pass++) await tickPipelines([], f.h.ports);
      const result = current();
      expect(result.lastPassedCommit).toBe(accepted);
      expect(result.state, result.stateDetail ?? "").toBe("running");
      expect(result.runs[0]!.attempts).toHaveLength(2);
      expect(result.runs[0]!.attempts[1]).toMatchObject({ n: 2, state: "running",
        launchId: receipts[0]!.launchId, conversationId: receipts[0]!.conversationId });
      expect(receipts).toHaveLength(1);
      expect(f.h.spawnInputs).toHaveLength(2);
      expect(calls).toHaveLength(fault === "before admission" ? 2 : 1);
      // Nothing was reserved, so the retry keeps its original request key.
      expect(new Set(calls).size).toBe(1);
      if (fault === "before admission") {
        expect(result.task).toBe(revisedTask);
        expect(f.h.spawnInputs[1]!.title).toContain(revisedTask);
        // The refused call counts toward the bounded snapshot retry.
        expect(refusedBeforeRetry).toBe(1);
      }
    } finally { f.close(); }
  });

test.each(["clean", "staged", "staged-unstaged", "saved-intent"] as const)(
  "a dead repair retains accepted history after rollback (%s)", async shape => {
    const f = await fixture();
    try {
      const clock = f.h.ports.now(); f.h.ports.now = () => clock;
      f.h.ports.resumeSeveredTurn = async () => true;
      const older = await f.commit("earlier implementation");
      const accepted = await f.commit("accepted implementation");
      f.refuse(); await f.finish();
      const original = structuredClone(current().runs[0]!.attempts[0]!);
      expect(original.publicationRepair?.sha).toBe(accepted);
      const receipts = path.join(stageGitReceiptDirectory(original.launchId!), "commits");
      const recorded = fs.readdirSync(receipts).sort().map(name => [name, fs.readFileSync(path.join(receipts, name), "utf8")]);
      expect(recorded.map(([name]) => name)).toEqual(expect.arrayContaining([older, accepted]));
      f.h.durableTurns.set(original.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(clock) });
      if (shape === "saved-intent") {
        const stopped = await repairController(f, "intent");
        expect(stopped.code, stopped.stderr).toBe(0);
        expect(current().runs[0]!.attempts[0]!.publicationRepair?.commitStartedHead).toBe(accepted);
      }
      // Move only this fixture's checkout to an older, genuinely receipted
      // commit. Both accepted commits retain their creation receipts.
      await f.git(f.lane(), "update-ref", "HEAD", older, accepted);
      await f.git(f.lane(), "restore", "--source=HEAD", "--staged", "--worktree", "--", "file.txt");
      if (shape === "staged" || shape === "staged-unstaged") {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "staged repair\n");
        await f.agentGit(f.lane(), "add", "file.txt");
      }
      if (shape === "staged-unstaged") fs.writeFileSync(path.join(f.lane(), "file.txt"), "unstaged remainder\n");
      const tree = await f.git(f.lane(), "write-tree");
      const contents = fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8");
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      f.h.setConversationActive(false);
      f.h.ports.conversationTurnInterrupted = async () => "dead";
      const execute = f.h.ports.exec;
      const mutations: string[] = [];
      f.h.ports.exec = async (command, args, ...rest) => {
        if (command === "git" && ["restore", "add", "commit", "push"].includes(args[0]!)) mutations.push(args[0]!);
        return execute(command, args, ...rest);
      };
      await tickPipelines([], f.h.ports);
      const result = current(), attempt = result.runs[0]!.attempts[0]!;
      expect(result.state).toBe("needs_decision");
      expect(result.lastPassedCommit).toBe(accepted);
      expect(result.publishedCommit).toBeNull();
      expect(result.cursor?.stageId).toBe("build");
      expect(attempt.report).toEqual(original.report);
      expect(attempt.verdict).toEqual(original.verdict);
      expect(attempt.publicationRepair?.sha).toBe(accepted);
      expect(attempt.publicationRepair?.committedSha).toBeUndefined();
      expect(result.runs[0]!.attempts).toHaveLength(1);
      expect(mutations).toEqual([]);
      expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(older);
      expect(await f.git(f.lane(), "write-tree")).toBe(tree);
      expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe(contents);
      expect(fs.readdirSync(receipts).sort().map(name => [name, fs.readFileSync(path.join(receipts, name), "utf8")])).toEqual(recorded);
      expect(await f.git(f.repo, "ls-remote", "--heads", "origin", result.delivery!.target.branch)).toBe("");
    } finally { f.close(); }
  });

test.each(["committed", "staged", "parked-staged", "committed-staged", "staged-unstaged", "unstaged", "live"] as const)(
  "a requested publication repair hands a %s dead producer head to review", async shape => {
    const f = await fixture();
    try {
      let clock = f.h.ports.now();
      f.h.ports.now = () => clock;
      let sends = 0;
      f.h.ports.resumeSeveredTurn = async () => { sends++; return true; };
      const accepted = await f.commit("implementation");
      f.refuse(); await f.finish();
      const original = structuredClone(current().runs[0]!.attempts[0]!);
      expect(original.publicationRepair?.requestedAt).toBeDefined();
      expect(sends).toBe(1);
      f.h.durableTurns.set(original.agentPath!, { turn: "busy", message: null,
        lastRecordAt: Date.parse(f.h.ports.now()) });
      let repaired = accepted;
      if (shape === "committed" || shape === "committed-staged" || shape === "live") repaired = await f.commit("producer repair");
      const parent = repaired;
      if (shape === "staged" || shape === "parked-staged" || shape === "staged-unstaged" || shape === "unstaged" || shape === "committed-staged") {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "staged producer repair\n");
        if (shape !== "unstaged") await f.agentGit(f.lane(), "add", "file.txt");
        if (shape === "staged-unstaged") fs.writeFileSync(path.join(f.lane(), "file.txt"), "unstaged remainder\n");
      }
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      if (shape === "parked-staged") {
        clock = new Date(Date.parse(clock) + 21 * 60_000).toISOString();
        f.h.advanceWallClock(21 * 60_000);
        await tickPipelines([], f.h.ports);
        expect(current().state).toBe("needs_decision");
      }
      f.h.setConversationActive(shape === "live");
      f.h.ports.conversationTurnInterrupted = async () => shape === "live" ? null : "dead";
      if (shape === "parked-staged") expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
      await tickPipelines([], f.h.ports);
      const result = current();
      const attempt = result.runs[0]!.attempts[0]!;
      expect(attempt.report).toEqual(original.report);
      expect(attempt.verdict).toEqual(original.verdict);
      expect(result.runs[0]!.attempts).toHaveLength(1);
      expect(sends).toBe(1);
      if (shape === "live") {
        expect(result.lastPassedCommit).toBe(accepted);
        expect(result.cursor?.stageId).toBe("build");
        expect(attempt.publicationRepair?.committedSha).toBeUndefined();
        expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(repaired);
        return;
      }
      if (shape === "staged" || shape === "parked-staged" || shape === "staged-unstaged" || shape === "committed-staged") {
        repaired = await f.git(f.lane(), "rev-parse", "HEAD");
        expect(repaired).not.toBe(accepted);
        expect(await f.git(f.lane(), "show", "HEAD:file.txt")).toBe("staged producer repair");
        expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(parent);
      }
      if (shape === "unstaged") {
        expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe("implementation\n");
        expect(attempt.publicationRepairAbandonment?.reason).toContain("discarded unstaged");
      }
      expect(result).toMatchObject({ state: "running", lastPassedCommit: repaired, publishedCommit: repaired,
        cursor: { stageId: "review", state: "pending" } });
      expect(await f.git(f.remote, "rev-parse", result.delivery!.target.branch)).toBe(repaired);
      expect(attempt.publicationRepair?.committedSha).toBe(repaired);
      expect(attempt.publicationRepairAbandonment?.reason).toContain("host is gone");
      expect(await f.git(f.lane(), "status", "--porcelain")).toBe("");
      await tickPipelines([], f.h.ports);
      const reviewer = current().runs.find(run => run.stageId === "review")?.attempts[0];
      expect(reviewer?.effectiveRole.roleId).toBe("reviewer");
      const start = JSON.parse(fs.readFileSync(path.join(stageGitReceiptDirectory(reviewer!.launchId!), "start.json"), "utf8"));
      expect(start.head).toBe(repaired);
      expect(start.worktree).toBe(f.lane());
    } finally { f.close(); }
  });

test.each(["dead", "unhosted", "scoped-unhosted", "conflict", "idle", "running", "missing", "attention", "unavailable", "aborted"] as const)(
  "publication repair uses native host absence with a completed turn (%s)", async state => {
    const f = await fixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "repair-host-proof-"));
    const journal = new RuntimeJournal(path.join(root, "runtime.sqlite"));
    const host = new RuntimeHost(journal);
    const socketPath = path.join(root, "host.sock");
    const priorSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
    let server: ReturnType<typeof serveRuntimeHost> | undefined;
    process.env.LLV_RUNTIME_HOST_SOCKET = socketPath;
    try {
      const clock = f.h.ports.now(); f.h.ports.now = () => clock;
      f.h.ports.resumeSeveredTurn = async () => true;
      const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
      const worker = current().runs[0]!.attempts[0]!;
      f.h.durableTurns.set(worker.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(clock) });
      const repaired = await f.commit("producer repair");
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      if (state !== "unavailable") {
        server = serveRuntimeHost(socketPath, { handle: request => host.handle(request) });
        await once(server, "listening");
      }
      if (state !== "missing" && state !== "unavailable") {
        journal.append({ scope: { type: "session", id: "repair-owner" }, kind: "session-status",
          payload: { conversationId: worker.conversationId!, sessionKey: { engine: "codex", sessionId: "repair-owner" },
            hostKind: "codex-app-server", host: state === "idle" || state === "running" ? "hosted" : state === "attention" ? "dead" : state === "scoped-unhosted" || state === "aborted" ? "unhosted" : state,
            turn: state === "running" ? "running" : "idle", attentionIds: state === "attention" ? ["repair-attention"] : [] },
        });
      }
      const abort = new AbortController();
      if (state === "aborted") abort.abort();
      const production = defaultPipelinePorts({ runtimeObservation: {
        ...(state === "scoped-unhosted" ? { conversationIds: ["other-runtime-session"] } : {}),
        ...(state === "aborted" ? { signal: abort.signal } : {}),
      } });
      const gone = state === "dead" || state === "unhosted" || state === "scoped-unhosted";
      if (production.publicationRepairProducerGone) expect(await production.publicationRepairProducerGone(worker.conversationId!)).toBe(gone ? true
        : state === "idle" || state === "running" ? false : null);
      f.h.ports.conversationAgentActive = production.conversationAgentActive;
      f.h.ports.publicationRepairProducerGone = production.publicationRepairProducerGone;
      // A completed host turn suppresses the interruption probe. Custody
      // still reads the native session's independent host-absence evidence.
      f.h.ports.conversationTurnInterrupted = async () => null;
      await tickPipelines([], f.h.ports);
      expect(current().lastPassedCommit).toBe(gone ? repaired : accepted);
      expect(current().cursor?.stageId).toBe(gone ? "review" : "build");
    } finally {
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
      if (priorSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
      else process.env.LLV_RUNTIME_HOST_SOCKET = priorSocket;
      journal.close(); fs.rmSync(root, { recursive: true, force: true }); f.close();
    }
  });

async function repairController(f: Awaited<ReturnType<typeof fixture>>, crash: "intent" | "commit" | "accepted" | null, race?: "index" | "worktree", hosted = false) {
  return realExec("bun", ["-e", `
      const { spyOn } = await import("bun:test");
      const pullRequests = await import("./src/lib/pipelines/stagePullRequest.ts");
      spyOn(pullRequests, "ensureStagePullRequest").mockImplementation(async () => ({ ok: true }));
      const { defaultPipelinePorts, tickPipelines } = await import("./src/lib/pipelines/engine.ts");
      const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
      const { realExec } = await import("./src/lib/workflows/provision.ts");
      const ports = defaultPipelinePorts();
      ports.now = () => ${JSON.stringify(f.h.ports.now())};
      ports.structuredDeliveryPublication = () => "ready";
      ports.cpuAdmissionReconcile = async () => {};
      ports.drainHold = () => null;
      ports.deferStageGit = false;
      ports.scheduleTick = () => {};
      ports.conversationAgentActive = async () => false;
      ports.publicationRepairProducerGone = undefined;
      ports.publicationRepairProducerState = async () => ${hosted} ? "idle" : "gone";
      ports.conversationTurnInterrupted = async () => ${hosted} ? "idle" : "dead";
      ports.conversationDeliveryOutstanding = () => false;
      ports.resumeSeveredTurn = async () => true;
      // This child has no registry, so the default read calls the ask failed.
      if (${hosted}) ports.stageRepairDelivery = async () => ({ operationId: "repair-ask", state: "delivered", safeToReplace: false });
      ports.durableTurnEvidence = async () => {
        const repair = loadPipelines()[0].runs[0].attempts[0].publicationRepair;
        const ts = Math.max(Date.parse(ports.now()), repair.messageTs ?? 0) + 1;
        return ${hosted} ? { turn: "terminal", message: { text: "Repaired", ts }, lastRecordAt: ts }
          : { turn: "busy", message: null };
      };
      ports.spawnAgent = async () => { throw new Error("unexpected producer launch"); };
      let raced = false, checkpointValidated = false;
      ports.exec = async (...args) => {
        const repair = loadPipelines()[0].runs[0].attempts[0].publicationRepair;
        if (${JSON.stringify(crash)} === "accepted" && repair.committedSha
          || ${JSON.stringify(crash)} === "intent" && repair.commitStartedHead && !repair.committedSha) process.exit(0);
        const result = await realExec(...args);
        if (args[0] === "git" && args[1].join(" ") === "diff --quiet --no-ext-diff --no-textconv" && result.code === 0) checkpointValidated = true;
        if (${JSON.stringify(race ?? null)} && checkpointValidated && !raced && repair.commitStartedHead && !repair.committedSha
          && args[0] === "git" && args[1][0] === "status") {
          raced = true;
          const fs = await import("node:fs"), path = await import("node:path");
          const lane = loadPipelines()[0].worktreeDir;
          fs.writeFileSync(path.join(lane, "file.txt"), "later staged work\\n");
          if (${JSON.stringify(race ?? null)} === "index") {
            const staged = await realExec("git", ["add", "file.txt"], lane);
            if (staged.code !== 0) throw new Error(staged.stderr);
          }
        }
        if (${JSON.stringify(crash)} === "commit" && args[0] === "git" && args[1][0] === "commit" && result.code === 0) process.exit(0);
        return result;
      };
      await tickPipelines([], ports);
    `], process.cwd(), { ...process.env }, { timeoutMs: 30_000 });
}

test.each(["automatic", "retry-stage", "foreign", "dirty", "missing-receipt"] as const)(
  "a live-origin repair intent survives later host loss (%s)", async shape => {
    const f = await fixture();
    try {
      const clock = f.h.ports.now(); f.h.ports.now = () => clock;
      f.h.ports.resumeSeveredTurn = async () => true;
      const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
      const original = structuredClone(current().runs[0]!.attempts[0]!);
      const repaired = await f.commit("producer repair");
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      const stopped = await repairController(f, "intent", undefined, true);
      expect(stopped.code, stopped.stderr).toBe(0);
      const checkpoint = current().runs[0]!.attempts[0]!.publicationRepair!;
      expect(checkpoint.commitStartedHead).toBe(repaired);
      expect(checkpoint.commitCustody).toBeUndefined();
      expect(checkpoint.committedSha).toBeUndefined();
      const receipt = path.join(stageGitReceiptDirectory(original.launchId!), "commits", repaired);
      expect(fs.readFileSync(receipt, "utf8")).toBe("");
      let expectedHead = repaired;
      if (shape === "foreign") {
        const foreign = path.join(f.root, "foreign-live-replay");
        await f.git(f.repo, "worktree", "add", "--detach", foreign, repaired);
        await f.git(foreign, "commit", "--allow-empty", "-m", "foreign repair");
        expectedHead = await f.git(foreign, "rev-parse", "HEAD");
        await f.git(f.lane(), "update-ref", "HEAD", expectedHead, repaired);
      }
      if (shape === "dirty") {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "later staged work\n");
        await f.agentGit(f.lane(), "add", "file.txt");
      }
      if (shape === "missing-receipt") fs.unlinkSync(receipt);
      if (shape === "retry-stage") {
        const parked = current();
        parked.state = "needs_decision";
        expect(checkpoint.parkDetail).toBeDefined();
        parked.stateDetail = checkpoint.parkDetail!;
        savePipelines([parked]);
        f.h.ports.conversationTurnInterrupted = async () => "dead";
        expect((await rawPatchPipeline(parked.id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
      }
      const resumed = await repairController(f, null);
      expect(resumed.code, resumed.stderr).toBe(0);
      const result = current(), attempt = result.runs[0]!.attempts[0]!;
      expect(attempt.report).toEqual(original.report);
      expect(attempt.verdict).toEqual(original.verdict);
      expect(result.runs[0]!.attempts).toHaveLength(1);
      // A refusal rolls the producer's own work back and leaves foreign work.
      expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(shape === "dirty" ? accepted : expectedHead);
      expect(await f.git(f.lane(), "merge-base", "--is-ancestor", accepted, expectedHead)).toBe("");
      if (shape === "automatic" || shape === "retry-stage") {
        expect(result).toMatchObject({ state: "running", lastPassedCommit: repaired, publishedCommit: repaired,
          cursor: { stageId: "review", state: "pending" } });
        expect(attempt.publicationRepair?.committedSha).toBe(repaired);
        expect(fs.readFileSync(receipt, "utf8")).toBe("");
        expect(await f.git(f.lane(), "status", "--porcelain")).toBe("");
      } else {
        expect(result.state).toBe("needs_decision");
        expect(result.stateDetail).toContain(expectedHead);
        expect(result.lastPassedCommit).toBe(accepted);
        expect(attempt.publicationRepair?.committedSha).toBeUndefined();
        expect(await f.git(f.repo, "ls-remote", "--heads", "origin", result.delivery!.target.branch)).toBe("");
        if (shape === "dirty") {
          expect(await f.git(f.lane(), "rev-parse", retainedPublicationRepairRef(result.id, repaired))).toBe(repaired);
          expect(await f.git(f.lane(), "status", "--porcelain")).toBe("");
        }
      }
    } finally { f.close(); }
  });

test("a controller restart adopts the dead producer repair checkpoint without another commit", async () => {
  const f = await fixture();
  try {
    const clock = f.h.ports.now();
    f.h.ports.now = () => clock;
    f.h.ports.resumeSeveredTurn = async () => true;
    const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
    const original = structuredClone(current().runs[0]!.attempts[0]!);
    fs.writeFileSync(path.join(f.lane(), "file.txt"), "staged repair\n");
    await f.agentGit(f.lane(), "add", "file.txt");
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    const stopped = await repairController(f, "accepted");
    expect(stopped.code, stopped.stderr).toBe(0);
    const checkpoint = current().runs[0]!.attempts[0]!.publicationRepair!;
    expect(checkpoint.committedSha).toBeDefined();
    expect(checkpoint.republishQueued).toBeUndefined();
    const abandonment = current().runs[0]!.attempts[0]!.publicationRepairAbandonment;
    expect(abandonment?.at).toBe(clock);
    expect(abandonment?.reason).toContain("host is gone");
    expect(current().lastPassedCommit).toBe(accepted);
    const restarted = await repairController(f, null);
    expect(restarted.code, restarted.stderr).toBe(0);
    expect(current()).toMatchObject({ lastPassedCommit: checkpoint.committedSha,
      publishedCommit: checkpoint.committedSha, cursor: { stageId: "review", state: "pending" } });
    expect(current().runs[0]!.attempts[0]!.report).toEqual(original.report);
    expect(current().runs[0]!.attempts[0]!.publicationRepairAbandonment).toEqual(abandonment);
    expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(accepted);
  } finally { f.close(); }
});

test.each(["active", "unknown", "idle", "queued", "background", "revived", "revived-clean", "unrecorded", "rewritten", "untracked", "no-review", "discard-refused"] as const)(
  "a dead publication repair preserves custody or restores its proven refusal (%s)", async fence => {
    const f = await fixture();
    try {
      const clock = f.h.ports.now();
      f.h.ports.now = () => clock;
      f.h.ports.resumeSeveredTurn = async () => true;
      const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
      const original = current().runs[0]!.attempts[0]!;
      expect(original.publicationRepair?.requestedAt).toBeDefined();
      f.h.durableTurns.set(original.agentPath!, { turn: "busy", message: null,
        lastRecordAt: Date.parse(f.h.ports.now()) });
      const repaired = fence === "rewritten" ? accepted : await f.commit("producer repair");
      if (fence !== "revived-clean") {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "staged repair\n");
        await f.agentGit(f.lane(), "add", "file.txt");
      }
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      f.h.setConversationActive(fence === "active" ? true : fence === "unknown" ? null : false);
      f.h.ports.conversationTurnInterrupted = async () => fence === "idle" ? "idle" : "dead";
      if (fence === "queued") f.h.ports.conversationDeliveryOutstanding = () => true;
      if (fence === "background") f.h.durableTurns.set(original.agentPath!, { turn: "busy", message: null,
        backgroundTasks: [{ id: "repair-command", kind: "command", startedAt: Date.parse(clock), expiresAt: null }] });
      if (fence === "unrecorded") fs.unlinkSync(path.join(stageGitReceiptDirectory(original.launchId!), "commits", repaired));
      if (fence === "rewritten") await f.agentGit(f.lane(), "commit", "--amend", "-m", "rewritten repair");
      if (fence === "untracked") fs.writeFileSync(path.join(f.lane(), "untracked.txt"), "preserve this\n");
      if (fence === "no-review") {
        const stored = current(); stored.stages[0]!.next = null; savePipelines([stored]);
      }
      let restoreCalls = 0;
      if (fence === "discard-refused") {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "unstaged repair\n");
        const execute = f.h.ports.exec;
        f.h.ports.exec = async (command, args, ...rest) => {
          if (command === "git" && args[0] === "restore" && !rest[1]?.GIT_INDEX_FILE) {
            restoreCalls++; return { code: 1, stdout: "", stderr: "restore refused" };
          }
          return execute(command, args, ...rest);
        };
      }
      if (fence === "revived" || fence === "revived-clean") {
        const execute = f.h.ports.exec;
        f.h.ports.exec = async (command, args, ...rest) => {
          if (command === "git" && (fence === "revived" && args[0] === "write-tree"
            || fence === "revived-clean" && args[0] === "diff" && args[1] === "--quiet" && args.includes(accepted))) f.h.setConversationActive(true);
          return execute(command, args, ...rest);
        };
      }
      const head = await f.git(f.lane(), "rev-parse", "HEAD");
      await tickPipelines([], f.h.ports);
      expect(current().lastPassedCommit).toBe(accepted);
      expect(current().publishedCommit).not.toBe(head);
      expect(current().cursor?.stageId).toBe("build");
      expect(current().runs[0]!.attempts[0]!.publicationRepair?.committedSha).toBeUndefined();
      const restoredRefusal = ["untracked", "no-review", "discard-refused"].includes(fence);
      expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(restoredRefusal ? accepted : head);
      expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe(restoredRefusal ? "implementation\n"
        : fence === "revived-clean" ? "producer repair\n" : "staged repair\n");
      if (restoredRefusal) {
        expect(current().state).toBe("needs_decision");
        expect(current().runs[0]!.attempts[0]!.publicationRepair?.rollback?.phase).toBe("done");
        expect(await f.git(f.lane(), "status", "--porcelain")).toBe("");
        expect(await f.git(f.lane(), "cat-file", "-t", head)).toBe("commit");
      }
      if (fence === "discard-refused") {
        expect(restoreCalls).toBe(1);
        const reason = current().runs[0]!.attempts[0]!.publicationRepairAbandonment?.reason;
        expect(reason).toContain("discarding unstaged repair");
        expect(reason).not.toContain("discarded unstaged repair");
        expect(await f.git(f.lane(), "show", ":file.txt")).toBe("implementation");
      }
    } finally { f.close(); }
  });

test("a dead producer's clean repair commit is published on a lane without a review stage", async () => {
  const f = await fixture();
  try {
    const clock = f.h.ports.now(); f.h.ports.now = () => clock;
    f.h.ports.resumeSeveredTurn = async () => true;
    const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
    const worker = current().runs[0]!.attempts[0]!;
    f.h.durableTurns.set(worker.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(clock) });
    const repaired = await f.commit("producer repair");
    const stored = current(); stored.stages[0]!.next = null; savePipelines([stored]);
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    f.h.setConversationActive(false);
    f.h.ports.conversationTurnInterrupted = async () => "dead";
    for (let pass = 0; pass < 4 && current().publishedCommit !== repaired; pass++) await tickPipelines([], f.h.ports);
    const result = current();
    expect(result.lastPassedCommit, result.stateDetail ?? "").toBe(repaired);
    expect(result.publishedCommit).toBe(repaired);
    expect(await f.git(f.lane(), "rev-parse", retainedPublicationRepairRef(result.id, repaired))).toBe(repaired);
    expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(accepted);
  } finally { f.close(); }
});

test.each(["staged", "staged-unstaged"] as const)("dead repair custody refuses a head moved after its producer receipt was proved (%s)", async shape => {
  const unstaged = shape === "staged-unstaged";
  const f = await fixture();
  try {
    const clock = f.h.ports.now(); f.h.ports.now = () => clock;
    f.h.ports.resumeSeveredTurn = async () => true;
    const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
    const worker = current().runs[0]!.attempts[0]!;
    f.h.durableTurns.set(worker.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(clock) });
    const repaired = await f.commit("producer repair");
    const foreign = path.join(f.root, "post-proof-repair");
    await f.git(f.repo, "worktree", "add", "--detach", foreign, repaired);
    await f.git(foreign, "commit", "--allow-empty", "-m", "unrecorded post-proof head");
    const moved = await f.git(foreign, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(f.lane(), "file.txt"), "staged repair\n");
    await f.agentGit(f.lane(), "add", "file.txt");
    if (unstaged) fs.writeFileSync(path.join(f.lane(), "file.txt"), "unstaged remainder\n");
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    f.h.setConversationActive(false);
    f.h.ports.conversationTurnInterrupted = async () => "dead";
    const execute = f.h.ports.exec;
    let moves = 0;
    f.h.ports.exec = async (command, args, ...rest) => {
      const result = await execute(command, args, ...rest);
      if (command === "git" && args.join(" ") === "ls-files --others --exclude-standard -z" && moves++ === 0) {
        const changed = await f.execute("git", ["update-ref", "HEAD", moved, repaired], f.lane());
        expect(changed.code, changed.stderr).toBe(0);
      }
      return result;
    };
    await tickPipelines([], f.h.ports);
    expect(moves).toBe(1);
    expect(current().lastPassedCommit).toBe(accepted);
    expect(current().stateDetail).toContain("repair head moved");
    expect(current().runs[0]!.attempts[0]!.publicationRepair?.committedSha).toBeUndefined();
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(moved);
    expect(await f.git(f.lane(), "show", ":file.txt")).toBe("staged repair");
    expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe(unstaged ? "unstaged remainder\n" : "staged repair\n");
  } finally { f.close(); }
});


test.each(["unchanged", "foreign", "legacy-foreign", "changed-index", "reset-index", "raced-index", "raced-worktree", "index-lock", "after-commit", "after-commit-foreign"] as const)(
  "repair custody replay preserves exact ownership (%s)", async shape => {
    const f = await fixture();
    try {
      const clock = f.h.ports.now(); f.h.ports.now = () => clock;
      f.h.ports.resumeSeveredTurn = async () => true;
      const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
      const original = structuredClone(current().runs[0]!.attempts[0]!);
      fs.writeFileSync(path.join(f.lane(), "file.txt"), "staged repair\n");
      await f.agentGit(f.lane(), "add", "file.txt");
      const tree = await f.git(f.lane(), "write-tree");
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      const stopped = await repairController(f, shape.startsWith("after-commit") ? "commit" : "intent");
      expect(stopped.code, stopped.stderr).toBe(0);
      const checkpoint = current().runs[0]!.attempts[0]!.publicationRepair!;
      expect(checkpoint.commitStartedHead).toBe(accepted);
      expect(checkpoint.committedSha).toBeUndefined();
      expect(current().lastPassedCommit).toBe(accepted);
      let foreignHead: string | undefined;
      if (shape === "foreign" || shape === "legacy-foreign" || shape === "after-commit-foreign") {
        const parent = await f.git(f.lane(), "rev-parse", "HEAD");
        const foreign = path.join(f.root, "foreign-replay");
        await f.git(f.repo, "worktree", "add", "--detach", foreign, parent);
        fs.writeFileSync(path.join(foreign, "file.txt"), "staged repair\n");
        await f.git(foreign, "add", "file.txt");
        await f.git(foreign, "commit", "--allow-empty", "-m", "foreign repair");
        foreignHead = await f.git(foreign, "rev-parse", "HEAD");
        // The checkpoint tree alone cannot prove ownership of this head.
        expect(await f.git(foreign, "rev-parse", "HEAD^{tree}")).toBe(tree);
        await f.git(f.lane(), "update-ref", "HEAD", foreignHead, parent);
      }
      if (shape === "legacy-foreign") {
        const stored = current();
        delete stored.runs[0]!.attempts[0]!.publicationRepair!.commitCustody;
        savePipelines([stored]);
      }
      if (shape === "reset-index") {
        await f.git(f.lane(), "restore", "--source=HEAD", "--staged", "--worktree", "--", "file.txt");
      }
      if (shape === "changed-index") {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "later staged work\n");
        await f.agentGit(f.lane(), "add", "file.txt");
      }
      if (shape === "index-lock") {
        const lock = `${await f.git(f.lane(), "rev-parse", "--path-format=absolute", "--git-path", "index")}.lock`;
        fs.writeFileSync(lock, "held\n");
        const refused = await repairController(f, null);
        expect(refused.code, refused.stderr).toBe(0);
        expect(current().state).toBe("running");
        expect(current().lastPassedCommit).toBe(accepted);
        expect(fs.readFileSync(lock, "utf8")).toBe("held\n");
        fs.unlinkSync(lock);
        expect(await f.git(f.lane(), "write-tree")).toBe(tree);
        // The unchanged custody intent recovers after the external lock is
        // released, without a manual retry or a replacement producer turn.
      }
      const resumed = await repairController(f, null, shape === "raced-index" ? "index" : shape === "raced-worktree" ? "worktree" : undefined);
      expect(resumed.code, resumed.stderr).toBe(0);
      const result = current();
      const attempt = result.runs[0]!.attempts[0]!;
      expect(attempt.report).toEqual(original.report);
      expect(attempt.verdict).toEqual(original.verdict);
      if (foreignHead || shape === "changed-index" || shape === "reset-index" || shape.startsWith("raced-")) {
        expect(result.state).toBe("needs_decision");
        expect(result.lastPassedCommit).toBe(accepted);
        expect(result.publishedCommit).not.toBe(foreignHead);
        expect(attempt.publicationRepair?.committedSha).toBeUndefined();
        expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(foreignHead ?? accepted);
        const staged = foreignHead || shape === "raced-worktree" ? "staged repair" : shape === "reset-index" ? "implementation" : "later staged work";
        const worktree = foreignHead ? "staged repair" : shape === "reset-index" ? "implementation" : "later staged work";
        expect(await f.git(f.lane(), "show", ":file.txt")).toBe(staged);
        expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe(`${worktree}\n`);
        expect(await f.git(f.repo, "ls-remote", "--heads", "origin", result.delivery!.target.branch)).toBe("");
      } else {
        const repaired = await f.git(f.lane(), "rev-parse", "HEAD");
        expect(repaired).not.toBe(accepted);
        expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(accepted);
        expect(await f.git(f.lane(), "rev-parse", "HEAD^{tree}")).toBe(tree);
        expect(result).toMatchObject({ lastPassedCommit: repaired, publishedCommit: repaired,
          cursor: { stageId: "review", state: "pending" } });
        expect(attempt.publicationRepair?.committedSha).toBe(repaired);
      }
    } finally { f.close(); }
  });


test.each(["committed", "dirty tail", "refused hook", "restart before ref", "restart after ref", "foreign", "missing receipt", "foreign prefix", "active during proof", "unknown during proof"] as const)(
  "a declined committed repair settles only its proved output (%s)", async shape => {
    const f = await fixture();
    try {
      let clock = f.h.ports.now(); f.h.ports.now = () => clock;
      f.h.ports.resumeSeveredTurn = async () => true;
      let native: "idle" | "active" | "unknown" = "idle";
      f.h.ports.publicationRepairProducerState = async () => native;
      f.h.ports.conversationTurnInterrupted = async () => "idle";
      f.h.ports.publicationRepairProducerGone = async () => false;
      const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
      const original = structuredClone(current().runs[0]!.attempts[0]!);
      expect(original.publicationRepair?.cleanHead?.sha).toBe(accepted);
      if (shape === "foreign prefix") {
        const foreign = path.join(f.root, "foreign-prefix");
        await f.git(f.repo, "worktree", "add", "--detach", foreign, accepted);
        await f.git(foreign, "commit", "--allow-empty", "-m", "foreign prefix");
        const tip = await f.git(foreign, "rev-parse", "HEAD");
        await f.git(f.lane(), "merge", "--ff-only", tip);
      }
      let repaired: string;
      if (shape === "foreign") {
        const foreign = path.join(f.root, "foreign-output");
        await f.git(f.repo, "worktree", "add", "--detach", foreign, accepted);
        await f.git(foreign, "commit", "--allow-empty", "-m", "foreign output");
        repaired = await f.git(foreign, "rev-parse", "HEAD");
        await f.git(f.lane(), "merge", "--ff-only", repaired);
      } else {
        fs.writeFileSync(path.join(f.lane(), "created.txt"), "committed repair output\n");
        await f.agentGit(f.lane(), "add", "created.txt");
        repaired = await f.commit("partial repair");
      }
      if (shape === "missing receipt") fs.unlinkSync(path.join(stageGitReceiptDirectory(original.launchId!), "commits", repaired));
      if (shape !== "committed") {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "remaining repair\n");
        fs.writeFileSync(path.join(f.lane(), "leftover.txt"), "untracked repair\n");
      }
      if (shape === "refused hook") {
        await f.agentGit(f.lane(), "add", "file.txt");
        fs.writeFileSync(path.join(f.hooks, "pre-commit"), "#!/bin/sh\necho 'repair hook refused' >&2\nexit 1\n", { mode: 0o700 });
        expect((await f.execute("git", ["commit", "-m", "refused repair"], f.lane())).code).not.toBe(0);
      }
      const foreign = ["foreign", "missing receipt", "foreign prefix"].includes(shape);
      const dirty = await f.git(f.lane(), "status", "--porcelain");
      const index = await f.git(f.lane(), "write-tree");
      clock = new Date(Date.parse(clock) + 1_000).toISOString();
      const ts = Date.parse(clock);
      f.h.durableTurns.set(original.agentPath!, { turn: "terminal", message: {
        text: '```json\n{"status":"fail","blocked":true,"blockedReason":"cannot finish repair"}\n```', ts }, lastRecordAt: ts });
      const execute = f.h.ports.exec;
      let interrupted = false;
      let proofHeld = false;
      f.h.ports.exec = async (...args) => {
        if (!proofHeld && shape.endsWith("during proof") && args[0] === "git" && args[1][0] === "rev-list") {
          proofHeld = true;
          native = shape === "active during proof" ? "active" : "unknown";
        }
        if (!interrupted && shape.startsWith("restart") && args[0] === process.execPath) {
          const intent = JSON.parse(fs.readFileSync(args[1][2]!, "utf8"));
          if (intent.args[0] === "update-ref") {
            interrupted = true;
            if (shape === "restart after ref") await execute(...args);
            return { code: 1, stdout: "", stderr: "controller settlement interrupted" };
          }
        }
        return execute(...args);
      };
      await settlePendingStageGit(f.h.ports);
      if (shape.endsWith("during proof")) {
        expect(proofHeld).toBe(true);
        expect(current().state).toBe("running");
        expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(repaired);
        expect(await f.git(f.lane(), "status", "--porcelain")).toBe(dirty);
        expect(await f.git(f.lane(), "write-tree")).toBe(index);
        clock = new Date(Date.parse(clock) + 30 * 60_000).toISOString();
        await settlePendingStageGit(f.h.ports);
        expect(current().state).toBe("running");
        expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(repaired);
        expect(await f.git(f.lane(), "write-tree")).toBe(index);
        native = "idle";
        f.h.ports.exec = execute;
        await settlePendingStageGit(f.h.ports);
      }
      if (shape.startsWith("restart")) {
        expect(interrupted).toBe(true);
        expect(current().state).toBe("running");
        expect(current().runs[0]!.attempts[0]!.publicationRepair?.rollback?.head).toBe(repaired);
        const restarted = await realExec(process.execPath, ["-e", `
          const { defaultPipelinePorts, settlePendingStageGit } = await import("./src/lib/pipelines/engine");
          const { loadPipelines } = await import("./src/lib/pipelines/store");
          const ports = { ...defaultPipelinePorts(), now: () => ${JSON.stringify(clock)}, scheduleTick: () => {},
            conversationAgentActive: async () => false, publicationRepairProducerState: async () => "idle",
            conversationDeliveryOutstanding: () => false };
          await settlePendingStageGit(ports);
          console.log(JSON.stringify(loadPipelines()[0].runs[0].attempts[0].publicationRepair));
        `], process.cwd(), { ...process.env }, { timeoutMs: 30_000 });
        expect(restarted.code, restarted.stderr).toBe(0);
        expect(JSON.parse(restarted.stdout)).toMatchObject({ rollback: { head: repaired, phase: "done" },
          outcome: { status: "rejected", reason: expect.stringContaining("cannot finish repair") } });
      }
      expect(current().state).toBe("needs_decision");
      expect(current().lastPassedCommit).toBe(accepted);
      expect(current().stateDetail).toContain("cannot finish repair");
      expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(foreign ? repaired : accepted);
      expect(await f.git(f.lane(), "status", "--porcelain")).toBe(foreign ? dirty : "");
      if (foreign) expect(await f.git(f.lane(), "write-tree")).toBe(index);
      else {
        expect(fs.existsSync(path.join(f.lane(), "created.txt"))).toBe(false);
        expect(fs.existsSync(path.join(f.lane(), "leftover.txt"))).toBe(false);
        expect(fs.readFileSync(path.join(f.lane(), "file.txt"), "utf8")).toBe("implementation\n");
      }
      // The producer commit remains an object after its branch is restored.
      expect(await f.git(f.lane(), "cat-file", "-t", repaired)).toBe("commit");
      if (!foreign) {
        const ref = retainedPublicationRepairRef(current().id, repaired);
        expect(await f.git(f.lane(), "rev-parse", ref)).toBe(repaired);
      }
    } finally { f.close(); }
  });

test.each(["idle", "gone", "active", "queued", "blocked", "dirty", "unknown", "revived", "in-flight", "unreadable", "expired read", "partial", "expired partial",
  "idle then gone", "gone partial", "expired gone partial", "gone running"] as const)(
  "a confirmed branch update during producer repair requires a settled worker (%s)", async mode => {
    const f = await fixture();
    try {
      const ports = f.h.ports;
      ports.resumeSeveredTurn = async () => true;
      const sha = await f.commit("work accepted for review");
      f.refuse();
      await f.finish();
      const repairing = current();
      const producer = repairing.runs[0]!.attempts[0]!;
      expect(producer.publicationRepair?.requestedAt).toBeDefined();
      fs.unlinkSync(path.join(f.hooks, "pre-push"));
      await f.git(f.repo, "push", "origin", sha + ":" + repairing.delivery!.target.branch);
      const { publishPipelineBranch } = await import("./git");
      const requested = await rawPatchPipeline(repairing.id, { action: "publish" }, ports);
      expect(requested.error).toBeUndefined();
      const receipt = await publishPipelineBranch(current(), ports.exec, { now: ports.now, acceptedSha: sha });
      expect(receipt).toMatchObject({ remote: "published", sha });
      if (mode === "dirty") fs.appendFileSync(path.join(f.lane(), "file.txt"), "pending edit");
      let reads = 0;
      let gone = mode.includes("gone") && mode !== "idle then gone";
      ports.conversationTurnInterrupted = async () => gone ? "dead" : "idle";
      const partial = mode.endsWith("partial") || mode === "idle then gone";
      const unreadable = partial || mode === "unreadable" || mode === "expired read";
      if (mode.startsWith("expired")) f.h.advanceWallClock(21 * 60_000);
      let transcriptReads = 0;
      let cleared = false;
      ports.durableTurnEvidence = async () => {
        if (!cleared && unreadable && (++transcriptReads === 2 || gone)) {
          if (partial) return { turn: "terminal", message: null };
          throw new Error("transcript busy");
        }
        return { turn: "terminal", message: null, backgroundTasks: !cleared && (transcriptReads === 1 || mode === "gone running")
          ? [{ id: "repair-command", kind: "command", startedAt: Date.parse(ports.now()), expiresAt: null }] : [] };
      };
      if (unreadable || mode === "gone running") {
        ports.conversationHostProcess = async () => gone ? { state: "gone", pid: null } : { state: "alive", pid: process.pid };
        ports.conversationBackgroundCommands = () => new Map([["repair-command", process.pid]]);
        ports.stageRepairDelivery = async () => ({ state: "delivered", safeToReplace: false, operationId: "repair" });
      }
      if (mode === "in-flight") ports.stageRepairDelivery = async () =>
        ({ state: "in-flight", safeToReplace: false, operationId: "pending" });
      ports.publicationRepairProducerState = async () => {
        if (mode === "revived") return reads++ ? "active" : "idle";
        if (mode === "active" || mode === "blocked" || mode === "unknown") return mode;
        return gone ? "gone" : "idle";
      };
      ports.conversationDeliveryOutstanding = () => mode === "queued";
      await tickPipelines([], ports);
      const updated = current();
      if (unreadable || mode === "gone running") {
        expect(updated.runs[0]!.attempts[0]!.publicationRepair?.settledAt).toBeUndefined();
        if (mode.startsWith("expired")) {
          expect(updated.state).toBe("needs_decision");
          expect(updated.stateDetail).toContain(partial ? "background ledger is unavailable" : "Producer transcript is unavailable");
          return;
        }
        expect(updated.cursor?.stageId).toBe("build");
        if (mode === "idle then gone") {
          gone = true;
          f.h.advanceWallClock(19 * 60_000);
          await tickPipelines([], ports);
          expect(current().cursor?.stageId).toBe("build");
          expect(current().runs[0]!.attempts[0]!.publicationRepair?.settledAt).toBeUndefined();
          f.h.advanceWallClock(60_000);
          await tickPipelines([], ports);
          expect(current().state).toBe("needs_decision");
          expect(current().stateDetail).toContain("background ledger is unavailable");
          return;
        }
        cleared = true;
        await tickPipelines([], ports);
        expect(current().cursor?.stageId).toBe("review");
        return;
      }
      const advance = mode === "gone" || mode === "idle";
      expect(updated.cursor?.stageId).toBe(advance ? "review" : "build");
      expect(updated.lastPassedCommit).toBe(sha);
      if (advance) {
        expect(updated.runs[0]!.attempts[0]!.publicationRepair?.settledAt).toBeDefined();
        expect(updated.publishedCommit).toBe(sha);
      }
    } finally { f.close(); }
  });
