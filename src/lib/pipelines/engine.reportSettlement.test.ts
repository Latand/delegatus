import { antigravityDefaultSessionsDir } from "@/lib/accounts/antigravity";
import {
  defaultPipelinePorts, durableStageTurnEvidence, entry, expect, fs, harness, loadPipelines, path,
  recoveryReport, runningStructuredStage, savePipelines, stageTranscript, test, tickPipelines,
} from "./engine.fixture";

const engines = ["antigravity", "claude", "codex"] as const;

async function reported(engine: typeof engines[number]) {
  const h = harness();
  await runningStructuredStage(h);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.effectiveRole.engine = engine;
  attempt.report = recoveryReport(h.ports.now());
  savePipelines([lane]);
  h.setConversationActive(true);
  const at = Date.parse(attempt.report.at);
  const tick = async () => {
    await tickPipelines([{ ...entry(h.ports.pathForConversation(attempt.conversationId!)!), engine, activity: "live" }], h.ports);
    return loadPipelines()[0]!.runs[0]!.attempts[0]!;
  };
  return { h, tick, at, attempt };
}

for (const engine of engines) {
  test(`${engine} settles a report on the first native turn end despite a live projection`, async () => {
    const { h, tick, at } = await reported(engine);
    const file = engine === "antigravity"
      ? path.join(antigravityDefaultSessionsDir(), "stage-1", "events.jsonl")
      : stageTranscript(engine, []);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    h.ports.pathForConversation = () => file;
    h.ports.sourcePathAllowed = engine === "antigravity" ? defaultPipelinePorts().sourcePathAllowed : name => name === file;
    h.ports.durableTurnEvidence = durableStageTurnEvidence;
    const append = (offset: number, record: object) => fs.appendFileSync(file,
      JSON.stringify({ timestamp: new Date(at + offset).toISOString(), ...record }) + "\n");
    fs.writeFileSync(file, "");
    if (engine === "antigravity") {
      append(-1, { type: "assistant.turn_end", data: { stopReason: "end_turn" } });
      append(1, { type: "session.model_change", data: {} });
      expect((await tick()).state).toBe("running");
      append(2, { type: "assistant.message", data: { content: "Final details" } });
    } else if (engine === "claude") {
      append(2, { type: "assistant", message: { role: "assistant", stop_reason: "tool_use",
        content: [{ type: "tool_use", id: "tool" }] } });
    } else {
      append(2, { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } });
    }
    expect((await tick()).state).toBe("running");
    if (engine === "antigravity") append(3, { type: "assistant.turn_end", data: { stopReason: "end_turn" } });
    if (engine === "claude") append(3, { type: "assistant", message: { role: "assistant", stop_reason: "end_turn",
      content: [{ type: "text", text: "Final details" }] } });
    if (engine === "codex") append(3, { type: "event_msg", payload: { type: "task_complete", turn_id: "turn",
      last_agent_message: "Final details" } });
    const settled = await tick();
    expect(settled.state).toBe("passed");
    expect(settled.completedAt).toBeTruthy();
    expect(settled.output).toContain("Final details");
  });

  test(`${engine} settles a stored report when the recorded process dies before turn end`, async () => {
    const { h, tick } = await reported(engine);
    h.ports.conversationHostProcess = async () => ({ state: "unknown", pid: null });
    expect((await tick()).state).toBe("running");
    h.ports.conversationHostProcess = async (_, options) => ({
      state: options?.requireProcessEvidence ? "gone" : "unknown", pid: 42,
    });
    expect((await tick()).state).toBe("passed");
  });
}

test("a launch exit must still match after checking for a live successor", async () => {
  const { h, tick, attempt } = await reported("antigravity");
  h.setConversationActive(null);
  let exited = true;
  h.ports.conversationHostExited = (id, launch) => exited && id === attempt.conversationId && launch === attempt.launchId;
  h.ports.conversationHostProcess = async () => ({ state: "alive", pid: 42 });
  expect((await tick()).state).toBe("running");
  h.ports.conversationHostProcess = async () => { exited = false; return { state: "unknown", pid: null }; };
  expect((await tick()).state).toBe("running");
  exited = true;
  h.ports.conversationHostProcess = async () => ({ state: "unknown", pid: null });
  expect((await tick()).state).toBe("passed");
});

test("only stage reports can read an Antigravity session file and links cannot escape its root", () => {
  const { sourcePathAllowed } = defaultPipelinePorts();
  const dir = path.join(antigravityDefaultSessionsDir(), "path-check");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "events.jsonl");
  fs.writeFileSync(file, "");
  expect(sourcePathAllowed(file)).toBe(false);
  expect(sourcePathAllowed(file, "antigravity")).toBe(true);
  fs.unlinkSync(file);
  fs.symlinkSync(stageTranscript("outside", []), file);
  expect(sourcePathAllowed(file, "antigravity")).toBe(false);
});
