/* A Viewer start, reduced to the answer-timer clock: a fresh process reads the
   nearest deadline back from the state directory it is given, arms for it and
   runs the pass its timer would run. Its clock is the instant the parent names,
   never the runner's wall clock. Used by formDeadlineClock.process.test.ts. */
import { runFormDeadlineClock, startFormDeadlineClock } from "./formDeadlineClock";
import { findPrototypeRound } from "./store";
import { prototypeWorld } from "./world";

const [reviewId, seat, project, at] = process.argv.slice(2) as [string, string, string, string];
const now = Date.parse(at);
if (!Number.isFinite(now)) throw new Error("the fixture needs the instant of this start");
const armed: number[] = [];
let fire: (() => void) | null = null;
startFormDeadlineClock({
  now: () => now,
  setTimer: (callback, ms) => { fire = callback; armed.push(ms); return armed.length; },
  clearTimer: () => {},
  deliver: async () => {},
  ownsTraffic: () => true,
  world: { ...prototypeWorld, orchestrator: name => name === project ? seat : null },
});
(fire as (() => void) | null)?.();
const results = await runFormDeadlineClock();
const decision = findPrototypeRound(null, reviewId)?.decision;
console.log(JSON.stringify({ pid: process.pid, armed: armed[0] ?? null, results, decidedBy: decision?.decidedBy ?? null, at: decision?.at ?? null,
  key: decision?.delivery.clientMessageId ?? null, recipient: decision?.delivery.conversationId ?? null }));
process.exit(0);
