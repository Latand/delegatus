import { expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { initializeStateCollectionsAsync } from "@/lib/state/sqliteStateStore";
import { setFormDeadlineBinding } from "@/lib/mcp/formDeadlineTool";
import { publishPrototype } from "./store";
import { readFormDeadline } from "./formDeadlines";
import { FORM_DEADLINE_IDLE_POLL_MS } from "./formDeadlineClock";
import { questions } from "./questionnaire.fixture";

/* The clock keeps its timer in memory, so a restart is proven by a second real
   process: each one reads the nearest deadline back from the state directory. */

const AT = "2026-12-01T10:00:00.000Z";
const LEGATUS = "conversation_legatus_restart";
const SEAT = "conversation_seat_restart";
const PROJECT = "project-restart";
const FIXTURE = path.join(import.meta.dir, "formDeadlineClock.restart.fixture.ts");

function designate(project: string, conversationId: string) {
  const clientRequestId = `designate-${conversationId}`;
  beginOrchestratorSeatIntent({ project, conversationId, clientRequestId, mandate: "Answer forms", mode: "existing", now: AT });
  if (completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, now: AT }).kind !== "activated") throw new Error("seat fixture");
}

/** One Viewer start at `at`: spawn, await its output and its exit, and stop only this child if it overruns. */
async function restart(reviewId: string, at: string) {
  const child = Bun.spawn([process.execPath, FIXTURE, reviewId, SEAT, PROJECT, at], { cwd: path.resolve(import.meta.dir, "../../.."),
    env: { ...process.env, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe" });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (exitCode !== 0) throw new Error(`restart fixture exited ${exitCode}: ${stderr.slice(-2000)}`);
    const line = stdout.trim().split("\n").at(-1)!;
    return { ...JSON.parse(line), pid: child.pid } as { pid: number; armed: number | null; results: Array<{ reviewId: string; outcome: string }>;
      decidedBy: unknown; at: string | null; key: string | null; recipient: string | null };
  } finally { clearTimeout(deadline); }
}

test("a deadline that passed while the Viewer was down fires at the next start, once, under the same message key", async () => {
  const state = process.env.LLV_STATE_DIR!;
  setSystemTime(new Date(AT));
  try {
    await initializeStateCollectionsAsync(path.join(state, "state.sqlite"), []);
    designate(ensureLegatusProject(), LEGATUS);
    designate(PROJECT, SEAT);
    fs.writeFileSync(path.join(state, "operator-settings.json"), JSON.stringify({ schemaVersion: 1, legatus: { enabled: true, changedAt: AT, changedBy: { kind: "operator" } } }));
    const form = await publishPrototype({ clientRequestId: "restart-form", title: "Restart form", questions }, null, { conversationId: SEAT }, PROJECT);
    await setFormDeadlineBinding(() => ({ kind: "worker", conversationId: LEGATUS, role: "legatus" }))(
      { clientRequestId: "restart", reviewId: form.id, at: new Date(Date.parse(AT) + 5 * 60_000).toISOString(), basis: "Before the seat's next wake." });
    expect(readFormDeadline(form.id)?.state).toBe("running");
  } finally { setSystemTime(); }
  const reviewId = (await import("./seatRounds")).loadSeatRounds(PROJECT)[0]!.id;

  // A start before the deadline (10:05) arms no later than it and decides nothing.
  const early = await restart(reviewId, "2026-12-01T10:02:00.000Z");
  expect(early.armed).toBe(FORM_DEADLINE_IDLE_POLL_MS);
  expect(early.results).toEqual([]);
  expect(early.decidedBy).toBeNull();
  expect(readFormDeadline(reviewId)?.state).toBe("running");

  // A start after the deadline arms for now and decides, whatever the runner's own clock says.
  const first = await restart(reviewId, "2026-12-01T10:06:00.000Z");
  expect(first.pid).not.toBe(process.pid);
  expect(first.armed).toBe(0);
  expect(first.results).toEqual([{ reviewId, outcome: "decided" }]);
  expect(first.decidedBy).toEqual({ kind: "legatus", conversationId: LEGATUS, via: "deadline" });
  expect(first.key).toBe(`prototype-decision:${reviewId}`);
  expect(first.recipient).toBe(SEAT);
  expect(readFormDeadline(reviewId)).toMatchObject({ state: "closed", closed: { reason: "decided" } });

  // Another start finds nothing armed and changes nothing.
  const second = await restart(reviewId, "2026-12-01T10:07:00.000Z");
  expect(new Set([early.pid, first.pid, second.pid]).size).toBe(3);
  expect(second.armed).toBe(FORM_DEADLINE_IDLE_POLL_MS);
  expect(second.results).toEqual([]);
  expect({ at: second.at, key: second.key, decidedBy: second.decidedBy }).toEqual({ at: first.at, key: first.key, decidedBy: first.decidedBy });
});
