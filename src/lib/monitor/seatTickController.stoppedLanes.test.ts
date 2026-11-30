/**
 * A lane that stands stopped comes back to the seat.
 *
 * The whole production path runs here: the gather reads stored pipeline rows,
 * the decision composes the wake, the controller delivers it and commits the
 * landing to a state file on disk, and every check starts a fresh controller
 * that reads that file again, which is what a restart reads.
 */
import {
  describe, expect, test, fs, os, path, runSeatTickCheck, harness, pipelineRecord, DEFAULT_SEAT_TICK_POLICY, defaultSeatTickSettings,
  emptySeatTickState, PROJECT, CONVERSATION, NOW, MINUTE, type PipelineFixture,
} from "./seatTickController.fixture";
import { effectiveSeatTickSettings } from "./seatTickSettings";
import type { SeatTickCheckInput, SeatTickPipelineInput } from "./types";

const HOUR = 60 * MINUTE;
const iso = (at: number) => new Date(at).toISOString();

/** A lane parked on a decision three hours before the first check. */
function parkedLane(id: string, stoppedForMs: number): PipelineFixture {
  return { id, state: "needs_decision", createdAt: iso(NOW - 40 * HOUR), movedAt: iso(NOW - stoppedForMs),
    attemptState: "needs_decision", stateDetail: "stage build asked which export format to keep" };
}

const stoppedInput = (id: string, since: number): SeatTickPipelineInput => ({ id, title: `lane ${id}`, state: "inert",
  updatedAt: iso(since), stageActivity: null, stageId: null, stopped: { state: "needs_decision", since: iso(since), reason: "a decision is owed" } });
const input = (pipelines: SeatTickPipelineInput[]): SeatTickCheckInput => ({
  project: PROJECT, now: NOW, seat: { conversationId: CONVERSATION, seatEpoch: 7, path: null, designatedAt: null, turn: "idle", activity: null },
  state: emptySeatTickState(), policy: DEFAULT_SEAT_TICK_POLICY,
  settings: effectiveSeatTickSettings(defaultSeatTickSettings(PROJECT), NOW, 60 * MINUTE),
  pipelines, tasks: [], events: [], pullRequests: [], pullRequestsUnavailable: null, signals: [], children: [], childrenUnavailable: null,
  ownLanes: [], changeFingerprint: "fixture",
});

/** A stored lane row with whatever else the case records on it. */
type Lane = PipelineFixture & { extra?: Record<string, unknown> };

/** One check per `step`, each by a controller that shares only the state file. */
async function watch(lanes: Lane[], hours: number, step = HOUR) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stopped-lanes-"));
  const stateFile = path.join(directory, "seat-tick.json");
  const wakes: { at: number; hour: number; text: string }[] = [];
  for (let at = NOW; at <= NOW + hours * HOUR; at += step) {
    const rig = harness({ stateFile, now: at });
    rig.deps.sources!.pipelines = () => lanes.map(({ extra, ...lane }) => ({ ...pipelineRecord(lane), ...extra })) as never;
    await runSeatTickCheck(PROJECT, rig.deps);
    for (const message of rig.sent) wakes.push({ at, hour: (at - NOW) / HOUR, text: message.text });
  }
  return wakes;
}

/** The hours whose wake re-raised the lane by name with its age and reason. */
const raised = (wakes: Awaited<ReturnType<typeof watch>>, id: string, state = "needs_decision") => wakes
  .filter(wake => wake.text.split("\n").some(line => line.startsWith(`- ${id} | ${state} `)))
  .map(wake => wake.hour);
/** The rows of one wake that re-raise a lane, in the order the wake lists them. */
const rows = (text: string) => text.split("\n").filter(line => /^- \S+ \| (needs_decision|needs_review|paused) /.test(line));
const summaries = (wakes: Awaited<ReturnType<typeof watch>>) => wakes.flatMap(wake => wake.text.split("\n")
  .filter(line => line.startsWith("- [signal] stopped-lanes — ")).map(line => ({ hour: wake.hour, line })));

describe("a stopped lane", () => {
  test("parked on a decision is raised again once it has stood more than 6 h, then daily", async () => {
    const lane = parkedLane("pipeline_parked", 3 * HOUR + MINUTE);
    const wakes = await watch([lane], 72);
    /* Stopped 3 h 01 m at the first check, so it passes 6 h at the fourth. */
    expect(raised(wakes, lane.id)).toEqual([3, 27, 51]);
    const first = wakes.find(wake => wake.hour === 3)!.text;
    expect(first).toContain("6h");
    expect(first).toContain("stage build asked which export format to keep");
    /* And the day-old one is summed up once a day. */
    expect(summaries(wakes).map(entry => entry.hour)).toEqual([21, 45, 69]);
  }, 60_000);

  test("an unreviewed head and a pause come back with their own reason, an operator's pause included", async () => {
    const stoppedAt = iso(NOW - 7 * HOUR);
    const wakes = await watch([
      { id: "pipeline_review", state: "needs_review", createdAt: iso(NOW - 40 * HOUR), movedAt: stoppedAt,
        stateDetail: "the last review failed and its fix was never re-reviewed",
        extra: { reviewPending: { stageId: "build", attempt: 1, fixStageId: "build", fixAttempt: 1, reviewedHead: null, currentHead: "a".repeat(40), verdict: "fail", findings: 1, at: stoppedAt } } },
      { id: "pipeline_held", state: "paused", createdAt: iso(NOW - 40 * HOUR), movedAt: stoppedAt,
        extra: { pausedState: "running", pausedAt: stoppedAt, pause: { reason: "waiting for the maintenance window", actor: { kind: "operator" } } } },
      { id: "pipeline_mine", state: "paused", createdAt: iso(NOW - 40 * HOUR), movedAt: stoppedAt,
        extra: { pausedState: "running", pausedAt: stoppedAt, pause: { reason: "holding for a deploy", actor: { kind: "agent", role: "orchestrator", conversationId: CONVERSATION } } } },
    ], 26);
    expect(raised(wakes, "pipeline_review", "needs_review")).toEqual([0, 24]);
    const line = (id: string) => wakes.flatMap(wake => rows(wake.text)).find(row => row.startsWith(`- ${id} |`))!;
    expect(line("pipeline_review")).toContain("never re-reviewed");
    expect(line("pipeline_held")).toContain("paused 7h");
    expect(line("pipeline_held")).toContain("waiting for the maintenance window");
    expect(line("pipeline_held")).toContain("operator");
    expect(line("pipeline_mine")).toContain("holding for a deploy");
    expect(raised(wakes, "pipeline_held", "paused")).toEqual([0, 24]);
    /* Past a day this seat's own pause also earns its pause reminder, which
       takes over from the row: between its two showings no row repeats it. */
    const named = wakes.filter(wake => wake.text.split("\n").some(row => row.startsWith("- [pipeline] pipeline_mine —") && row.includes("paused;")));
    expect(named.map(wake => wake.hour)).toEqual([17]);
    expect(named[0]!.text.split("\n").find(row => row.startsWith("- [pipeline] pipeline_mine —"))).toContain("stopped 1d");
    expect(raised(wakes, "pipeline_mine", "paused")).toEqual([0]);
  }, 60_000);

  test("lanes standing more than a day are summed up oldest first and bounded, and every one is raised within the day", async () => {
    /* Lane 00 is the oldest; the summary is read in that order. */
    const lanes = Array.from({ length: 24 }, (_, index) => parkedLane(`pipeline_${String(index).padStart(2, "0")}`, (60 - index) * HOUR))
      .reverse();
    const wakes = await watch(lanes, 3);
    const first = summaries(wakes)[0]!;
    expect(first.line.startsWith("- [signal] stopped-lanes — 24 ")).toBe(true);
    expect(first.line.match(/pipeline_\d+/g)).toEqual(Array.from({ length: 8 }, (_, index) => `pipeline_0${index}`));
    expect(first.line).toContain("and 16 more");
    expect(first.line).toContain("(needs_decision 2d 12h)");
    for (const wake of wakes) expect(rows(wake.text).length).toBeLessThanOrEqual(10);
    expect(new Set(wakes.flatMap(wake => rows(wake.text).map(row => row.split(" ")[1]))).size).toBe(24);
  }, 60_000);

  test("re-raising never wakes the seat inside the project's wake interval", async () => {
    const lanes = Array.from({ length: 14 }, (_, index) => parkedLane(`pipeline_${index}`, (7 + index / 3) * HOUR));
    const wakes = await watch(lanes, 30, 5 * MINUTE);
    expect(wakes.length).toBeGreaterThan(1);
    for (let index = 1; index < wakes.length; index++) expect(wakes[index]!.at - wakes[index - 1]!.at).toBeGreaterThanOrEqual(60 * MINUTE);
    /* Once everything has been raised, the board is quiet until the day is up,
       apart from the one summary the first lane to pass a day earns. */
    const between = wakes.filter(wake => wake.hour > 3 && wake.hour < 20);
    expect(between).toHaveLength(1);
    expect(between[0]!.text).toContain("- [signal] stopped-lanes — ");
    expect(rows(between[0]!.text)).toEqual([]);
  }, 120_000);

  test("the showing is remembered across real process restarts", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stopped-lanes-restart-"));
    const inputFile = path.join(directory, "input.json");
    fs.writeFileSync(inputFile, JSON.stringify(input([stoppedInput("pipeline_restart", NOW - 8 * HOUR)])));
    const run = async (now: number, mode = "check") => {
      const child = Bun.spawn([process.execPath, "src/lib/monitor/seatTickReminderProcess.fixture.ts", inputFile, String(now), mode], {
        env: { ...process.env, HOME: directory, XDG_CONFIG_HOME: path.join(directory, "config"), TMPDIR: directory,
          LLV_STATE_DIR: path.join(directory, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(stderr);
      return JSON.parse(stdout) as { kind: string; lanes: string[] };
    };
    expect((await run(NOW, "deliver")).lanes).toEqual(["pipeline_restart"]);
    expect((await run(NOW + 23 * HOUR)).lanes).toEqual([]);
    expect((await run(NOW + 24 * HOUR)).lanes).toEqual(["pipeline_restart"]);
  }, 60_000);
});
