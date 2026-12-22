import { expect, test, harness, create, realWorktreeLane, tickPipelines, loadPipelines, savePipelines, engineModule, durableStageTurnEvidence, fs, path } from "./engine.fixture";
import { GEMINI_QUOTA_LINE, gemini, writeGemini } from "./fixtures/antigravityTranscript";

const VERDICT = "Reviewed.\n\n```json\n{\"status\":\"pass\",\"findings\":[],\"confidence\":0.9}\n```";
const attempt = () => loadPipelines()[0]!.runs[0]!.attempts.at(-1)!;

const STAGE = { id: "review", kind: "run", role: { roleId: "reviewer" }, engine: "antigravity", model: "gemini-test", access: "read-only", prompt: "Review {{task}}", next: null };

/** One read-only Gemini stage on a live structured host, with the production
    evidence reader over a transcript of its own. */
async function geminiStage(outputs?: string[]) {
  const lane = outputs ? await realWorktreeLane("gemini-outputs", [{ ...STAGE, outputs }]) : null;
  const h = lane?.h ?? harness();
  let wall = lane ? Date.parse(h.ports.now()) : Date.parse("2026-11-03T09:00:00.000Z");
  h.ports.now = () => new Date(wall).toISOString();
  const transcript = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR!, "gemini-stage-")), "events.jsonl");
  fs.writeFileSync(transcript, "");
  const spawnAgent = h.ports.spawnAgent;
  h.ports.spawnAgent = async (input, reserved) => ({ ...await spawnAgent(input, reserved), transcript, paneId: null });
  h.ports.pathForConversation = id => id.startsWith("conversation_stage_") ? transcript : null;
  h.ports.conversationIdForPath = file => file === transcript ? "conversation_stage_1" : file === "/codex/creator.jsonl" ? "conversation_creator" : null;
  h.ports.sourcePathAllowed = () => true;
  h.ports.durableTurnEvidence = durableStageTurnEvidence;
  h.ports.conversationDeliveryOutstanding = () => false;
  h.setConversationActive(true);
  if (lane) {
    const [stored] = loadPipelines();
    Object.assign(stored!.runs[0]!.attempts[0]!, { paneId: null, agentPath: transcript });
    savePipelines([stored!]);
  } else {
    await create(h.ports, [STAGE] as never);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
  }
  expect(attempt()).toMatchObject({ state: "running", paneId: null, effectiveRole: { engine: "antigravity" } });
  const records: Record<string, unknown>[] = [];
  const write = (...next: Record<string, unknown>[]) => { records.push(...next); writeGemini(transcript, records); };
  write(gemini.start(wall + 1_000), gemini.asked(wall + 2_000, "Review"), gemini.turnStart(wall + 3_000));
  wall += 10_000;
  return { h, lane, write, now: () => wall, advance: (ms: number) => { wall += ms; } };
}

const report = (h: ReturnType<typeof harness>) => engineModule.reportStageCompletion({ verdict: "pass", summary: "Reviewed the change." },
  { kind: "agent", conversationId: "conversation_stage_1", role: "reviewer" }, h.ports);

test("a Gemini stage settles on its fenced verdict one pass after its turn ends, with its host still up", async () => {
  const f = await geminiStage();
  f.write(gemini.message(f.now(), VERDICT), gemini.turnEnd(f.now() + 100));
  f.advance(1_000);
  await tickPipelines([], f.h.ports);
  expect(attempt()).toMatchObject({ state: "passed", verdict: { status: "pass" } });
  expect(loadPipelines()[0]!.state).toBe("completed");
});

test("a Gemini stage settles on its stage_report once the turn ends, and records its declared outputs", async () => {
  const f = await geminiStage(["report.md"]);
  const { root, git, worktree } = f.lane!;
  fs.writeFileSync(path.join(worktree!, "report.md"), "Two files changed.\n");
  f.write(gemini.toolStart(f.now(), "call-report"));
  f.advance(1_000);
  expect((await report(f.h)).error).toBeUndefined();
  f.advance(1_000);
  await tickPipelines([], f.h.ports);
  expect(attempt().verdict ?? null).toBeNull();
  f.write(gemini.toolEnd(f.now(), "call-report"), gemini.message(f.now() + 100, "Done."), gemini.turnEnd(f.now() + 200));
  f.advance(1_000);
  await tickPipelines([], f.h.ports);
  expect(attempt()).toMatchObject({ state: "passed", verdict: { status: "pass" } });
  expect(await git(worktree!, "show", "--pretty=format:", "--name-only", "HEAD")).toBe("report.md");
  fs.rmSync(root, { recursive: true, force: true });
});

test.each(["live", "idle"] as const)("a Gemini turn still open is never settled, even on a complete verdict (%s host)", async ledger => {
  const f = await geminiStage();
  f.h.setConversationActive(ledger === "live" ? true : null);
  f.write(gemini.message(f.now(), VERDICT), gemini.toolStart(f.now() + 100, "call-next"));
  for (let pass = 0; pass < 6; pass += 1) { f.advance(30_000); await tickPipelines([], f.h.ports); }
  expect(attempt()).toMatchObject({ state: "running" });
  expect(attempt().verdict ?? null).toBeNull();
  expect(attempt().verdictRecovery).toBeUndefined();
});

test("a Gemini quota notice becomes a usage-limit wait with its reset and continues after it", async () => {
  const f = await geminiStage();
  const sent: string[] = [];
  f.h.ports.resolveProjectSpawn = (() => ({ kind: "exhausted", resetsAt: null })) as never;
  f.h.ports.resumeSeveredTurn = async input => { sent.push(input.clientMessageId); return true; };
  const noticedAt = f.now();
  f.write(gemini.message(noticedAt, `Reading the tests next.${GEMINI_QUOTA_LINE}`), gemini.turnEnd(noticedAt + 100));
  f.advance(1_000);
  await tickPipelines([], f.h.ports);
  const resetsAt = noticedAt / 1_000 + 2.5 * 3_600;
  expect(attempt()).toMatchObject({ state: "running", providerWait: { condition: { kind: "usage_limit" }, resetsAt,
    resumeAt: new Date(resetsAt * 1_000 + 60_000).toISOString() } });
  expect(loadPipelines()[0]!.stateDetail).toContain("antigravity usage limit");
  expect(attempt().verdictRecovery).toBeUndefined();
  f.advance(60 * 60_000);
  await tickPipelines([], f.h.ports);
  expect(sent).toEqual([]);
  f.advance(95 * 60_000);
  await tickPipelines([], f.h.ports);
  expect(sent).toHaveLength(1);
});
