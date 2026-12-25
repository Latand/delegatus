import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* State is sandboxed before anything that reads it loads: the team store, the
   operator spawn key behind a service claim, and the pipeline registry the real
   route module reaches. */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-lane-changes-route-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

const { NextRequest } = await import("next/server");
const { laneChangesGET } = await import("@/lib/laneReview/http");
const { createLaneRepo, LANE_BRANCH } = await import("@/lib/laneReview/gitFixture");
const { realExec } = await import("@/lib/workflows/provision");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { internalServiceHeaders } = await import("@/lib/agent/callerClaims");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/spawnPolicy");
const { claimInstall } = await import("@/lib/team/members");
const { MEMBER_COOKIE } = await import("@/lib/team/sessions");
const { resetTeamStoreForTests, teamStore } = await import("@/lib/team/store");

import type { LaneRepo } from "@/lib/laneReview/gitFixture";
import type { Pipeline } from "@/lib/pipelines/types";

/* Assembled, so no credential-shaped line sits in this file. */
const KEYWORD = ["pass", "word"].join("");
const SECRET = ["fixture", "value", "4242"].join("-");
const SAME_ORIGIN = { host: "localhost", "sec-fetch-site": "same-origin" };

let lane: LaneRepo;
let pipeline: Pipeline;

beforeEach(() => {
  lane = createLaneRepo(SANDBOX);
  lane.git("checkout", "-q", LANE_BRANCH);
  lane.git("restore", "--source=main", "assets/logo.bin");
  lane.write("src/config.ts", `const ${KEYWORD} = "${SECRET}";\n`);
  lane.commit("config");
  lane.git("checkout", "-q", "--detach");
  pipeline = lane.pipeline();
});

afterEach(() => {
  setCallerConversationResolverForTests(null);
  resetTeamStoreForTests();
  fs.rmSync(path.join(SANDBOX, "state", "team"), { recursive: true, force: true });
  lane.cleanup();
});

afterAll(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
});

const request = (query = "", headers: Record<string, string> = {}) =>
  new NextRequest(new URL(`/api/pipelines/${pipeline.id}/changes${query}`, "http://localhost"), { headers: { ...SAME_ORIGIN, ...headers } });
const read = (query?: Record<string, string>, headers?: Record<string, string>) =>
  laneChangesGET(request(query ? `?${new URLSearchParams(query)}` : "", headers), pipeline.id, { pipeline: (id) => (id === pipeline.id ? pipeline : null), exec: realExec });
const pairOf = async () => {
  const response = await read();
  expect(response.status).toBe(200);
  return ((await response.json()) as { summary: { base: string; head: string } }).summary;
};

describe("only a person reads a lane's changes", () => {
  test("the operator and the signed-in owner are answered", async () => {
    await pairOf();
    const owner = claimInstall(teamStore(), "Owner", { surface: "desktop", browser: "chrome" });
    expect((await read(undefined, { cookie: `${MEMBER_COOKIE}=${owner.cookie}` })).status).toBe(200);
  });

  test("an agent, a service, another site and a signed-out team caller are refused, for the list and for a file", async () => {
    const pair = await pairOf();
    const file = { base: pair.base, head: pair.head, path: "src/app.ts" };
    const agent = { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) };
    setCallerConversationResolverForTests(() => "conversation-agent");
    const refusals: Array<[string, Response]> = [["agent", await read(undefined, agent)], ["agent file", await read(file, agent)]];
    setCallerConversationResolverForTests(null);
    refusals.push(["service", await read(undefined, internalServiceHeaders("monitor"))]);
    refusals.push(["another site", await read(undefined, { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" })]);
    claimInstall(teamStore(), "Owner", { surface: "desktop", browser: "chrome" });
    refusals.push(["signed out", await read(undefined)], ["signed out file", await read(file)]);
    for (const [who, response] of refusals) {
      expect(`${who} ${response.status}`).toBe(`${who} 403`);
      if (who !== "another site") expect((await response.json()).code).toBe("operator_only");
    }
  });

  test("the real route refuses an agent before it looks for the lane", async () => {
    const { GET } = await import("./route");
    setCallerConversationResolverForTests(() => "conversation-agent");
    const response = await GET(request("", { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) }), { params: Promise.resolve({ id: "absent" }) });
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("operator_only");
  });
});

describe("one file", () => {
  test("is read over the named pair, with its secrets covered; anything else is refused", async () => {
    const { base, head } = await pairOf();
    const all = await (await read()).text();
    expect(all).toContain("[redacted]");
    expect(all).not.toContain(SECRET);
    const ok = await read({ base, head, path: "src/app.ts" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).file).toMatchObject({ path: "src/app.ts", op: "update", added: 2, removed: 1 });
    const covered = await (await read({ base, head, path: "src/config.ts" })).text();
    expect(covered).toContain("[redacted]");
    expect(covered).not.toContain(SECRET);
    expect((await read({ base, head, path: ":(glob)*" })).status).toBe(404);
    expect((await read({ base, head, path: "README.md" })).status).toBe(404);
    expect((await read({ base: "main", head, path: "src/app.ts" })).status).toBe(400);
    expect((await read({ base })).status).toBe(400);
    expect((await read({ base, head })).status).toBe(400);
  });

  test("a pair that was read stays readable after the branch moves", async () => {
    const { base, head } = await pairOf();
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.write("src/app.ts", "all new\n");
    lane.commit("more work");
    lane.git("checkout", "-q", "--detach");
    expect((await (await read({ base, head, path: "src/app.ts" })).json()).file).toMatchObject({ added: 2, removed: 1 });
    expect((await pairOf()).head).not.toBe(head);
  });
});

test("a direct request for a tiny file in a large comparison cannot read a patch", async () => {
  lane.git("checkout", "-q", LANE_BRANCH);
  lane.write("huge.txt", "a line of text\n".repeat(401));
  lane.commit("large change");
  const { base, head } = await pairOf();
  const response = await read({ base, head, path: "src/app.ts" });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "summary_only" });
  expect(await (await read()).text()).not.toContain("line five");
});
