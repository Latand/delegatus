import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-route-test-"));
process.env.LLV_STATE_DIR = root;
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const { GET } = await import("./route");
const { POST } = await import("./pairings/route");
const origin = "http://127.0.0.1:8899";
const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
const operator = () => ({ cookie: `llv_operator=${soloBrowserSession()}`, origin, host: "127.0.0.1:8899" });
const local = () => ({ headers: operator() });
test("status refreshes the targets and omits credential and poll secret", async () => {
  const { updateRelayStore } = await import("@/lib/externalRelay/store");
  const { startTestRelay } = await import("@/lib/externalRelay/testRelay");
  const reads: (string | undefined)[] = [];
  const service = await startTestRelay((req) => {
    reads.push(req.headers.authorization);
    return req.url === "/v1/targets"
      ? { body: { targets: [{ target_id: "linked_later", name: "Linked later", answered_by: "service", fallback: "service" }] } }
      : { status: 404 };
  });
  updateRelayStore((store) => ({
    ...store,
    relays: [
      {
        // Its own id: the targets rate limit is kept per relay id for the
        // whole process, which other relay suites share.
        id: "route_relay",
        origin: service.origin,
        api_base: `${service.origin}/v1`,
        name: "Test",
        description: "",
        credential: "secret_credential",
        owner: {
          namespace: "test",
          id: "owner",
          display_name: "Owner",
          handle: null,
        },
        pairedAt: new Date().toISOString(),
        paused: true,
        limits: {
          max_response_bytes: 1048576,
          max_wait_s: 25,
          max_answer_chars: 4000,
        },
        targets: [],
      },
    ],
    pending: [
      {
        id: "pending",
        origin,
        api_base: `${origin}/v1`,
        name: "Test",
        description: "",
        limits: {
          max_response_bytes: 1048576,
          max_wait_s: 25,
          max_answer_chars: 4000,
        },
        pairing_id: "pair",
        poll_secret: "secret_poll",
        code: "1234-5678",
        verify_url: null,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        poll_interval_s: 2,
      },
    ],
  }));
  try {
    const response = await GET(
      new NextRequest(`${origin}/api/external-relay`, local()),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(reads).toEqual(["Bearer secret_credential"]);
    expect(JSON.parse(text).relays[0].targets).toMatchObject([
      { id: "linked_later", name: "Linked later", engine: "codex-cloud" },
    ]);
    expect(text).toContain("pending");
    expect(text).not.toContain("secret_credential");
    expect(text).not.toContain("secret_poll");
  } finally {
    await service.close();
  }
});

test("status distinguishes the installation owner's review chat from the fallback pairing", async () => {
  const { readRelayStore, updateRelayStore } = await import("@/lib/externalRelay/store");
  const { destinationRelay, destinationTarget } = await import("@/lib/externalRelay/ownerDestination.fixture");
  const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
  const teams = await import("@/lib/team/store");
  const client = await import("@/lib/externalRelay/client");
  const discover = spyOn(client, "discoverRelay").mockRejectedValue(new Error("offline fixture"));
  const targets = spyOn(client, "fetchRelayTargets").mockRejectedValue(new Error("offline fixture"));
  const owner = { ...destinationRelay([destinationTarget("Installation bot")]), id: "installation_review" };
  const other = { ...destinationRelay([destinationTarget("Pairing bot")]), id: "pairing_review",
    owner: { ...owner.owner, id: "42" } };
  const original = readRelayStore();
  const team = teams.teamStore();
  team.insertMember({ id: "review-owner", name: "Owner", role: "owner", status: "active", color: "coral",
    telegram: { userId: owner.owner.id, username: null, firstName: null, linkedAt: owner.pairedAt },
    createdAt: owner.pairedAt, createdBy: "fixture", revokedAt: null });
  const session = mintSession(team, "review-owner", "telegram", { surface: "desktop", browser: "chrome" }, undefined, owner.owner.id);
  const destination = async () => {
    const response = await GET(new NextRequest(`${origin}/api/external-relay`, {
      headers: { ...operator(), cookie: `${MEMBER_COOKIE}=${session.value}` },
    }));
    expect(response.status).toBe(200);
    return (await response.json()).reviewDestination;
  };
  try {
    updateRelayStore(store => ({ ...store, relays: [other, owner] }));
    expect(await destination()).toEqual({ targetName: "Installation bot", installationOwner: true });
    updateRelayStore(store => ({ ...store, relays: [other, { ...owner, paused: true }] }));
    expect(await destination()).toEqual({ targetName: "Pairing bot", installationOwner: false });
  } finally {
    discover.mockRestore(); targets.mockRestore();
    updateRelayStore(() => original);
    teams.resetTeamStoreForTests();
    const file = teams.teamStoreFile();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  }
});
test("mutation guards cross origin and staging", async () => {
  const foreign = await POST(
    new NextRequest(`${origin}/api/external-relay/pairings`, {
      method: "POST",
      headers: { origin: "https://foreign.example", host: "127.0.0.1:8899" },
      body: "{}",
    }),
  );
  expect(foreign.status).toBe(403);
  process.env.LLV_STAGING = "1";
  try {
    const staging = await POST(
      new NextRequest(`${origin}/api/external-relay/pairings`, {
        method: "POST",
        headers: operator(),
        body: "{}",
      }),
    );
    expect(staging.status).toBe(409);
  } finally {
    delete process.env.LLV_STAGING;
  }
});
test("agent capability cannot read or mutate relay settings", async () => {
  const { setCallerConversationResolverForTests } = await import(
    "@/lib/agent/operatorAuthority"
  );
  const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import(
    "@/lib/agent/capabilityHeader"
  );
  setCallerConversationResolverForTests((digest) => (digest ? "agent" : null));
  try {
    const headers = {
      origin,
      host: "127.0.0.1:8899",
      [VIEWER_SPAWN_CAPABILITY_HEADER]: "A".repeat(43),
    };
    expect(
      (await GET(new NextRequest(`${origin}/api/external-relay`, { headers })))
        .status,
    ).toBe(403);
    expect(
      (
        await POST(
          new NextRequest(`${origin}/api/external-relay/pairings`, {
            method: "POST",
            headers,
            body: "{}",
          }),
        )
      ).status,
    ).toBe(403);
  } finally {
    setCallerConversationResolverForTests(null);
  }
});
test("a pairing the service ended leaves the store after one check", async () => {
  const { startTestRelay } = await import("@/lib/externalRelay/testRelay");
  const { updateRelayStore } = await import("@/lib/externalRelay/store");
  const { GET: CHECK } = await import("./pairings/[id]/route");
  const server = await startTestRelay(() => ({
    body: { status: "denied", reason: "Declined by the owner" },
  }));
  try {
    updateRelayStore((store) => ({
      ...store,
      pending: [
        {
          id: "ended",
          origin: server.origin,
          api_base: `${server.origin}/v1`,
          name: "Test",
          description: "",
          limits: {
            max_response_bytes: 1048576,
            max_wait_s: 25,
            max_answer_chars: 4000,
          },
          pairing_id: "pair-ended",
          poll_secret: "secret_poll",
          code: "1234-5678",
          verify_url: null,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          poll_interval_s: 2,
        },
      ],
    }));
    const checked = await CHECK(
      new NextRequest(`${origin}/api/external-relay/pairings/ended`, local()),
      { params: Promise.resolve({ id: "ended" }) },
    );
    expect(await checked.json()).toMatchObject({
      pairing: { status: "denied", reason: "Declined by the owner" },
    });
    const listed = await (
      await GET(new NextRequest(`${origin}/api/external-relay`, local()))
    ).json();
    expect(
      listed.pending.some((item: { id: string }) => item.id === "ended"),
    ).toBe(false);
  } finally {
    await server.close();
  }
});
test("settings this install refuses answer with local codes, never the service's", async () => {
  const { updateRelayStore, readRelayStore } = await import("@/lib/externalRelay/store");
  const { PATCH } = await import("./relays/[id]/route");
  updateRelayStore((store) => ({
    ...store,
    relays: store.relays.map((relay) =>
      relay.id === "route_relay"
        ? {
            ...relay,
            targets: [
              {
                id: "bot",
                name: "Bot",
                answered_by: "service",
                fallback: "service",
                enabled: true,
                engine: null,
                model: null,
                effort: null,
                project: null,
                concurrency: 1,
                hardCapMinutes: 30,
              },
            ],
          }
        : relay,
    ),
  }));
  const patch = (body: string) =>
    PATCH(
      new NextRequest(`${origin}/api/external-relay/relays/route_relay`, {
        method: "PATCH",
        headers: { ...operator(), "content-type": "application/json" },
        body,
      }),
      { params: Promise.resolve({ id: "route_relay" }) },
    );
  const answers = await Promise.all(
    [
      JSON.stringify({ target: { id: "missing" } }),
      JSON.stringify({ target: { id: "bot", concurrency: 9 } }),
      JSON.stringify({ target: { id: "bot", effort: "high" } }),
      "{not json",
      JSON.stringify({ unknown: true }),
      JSON.stringify({ target: { id: "bot", memberLimitPerHour: -1 } }),
      JSON.stringify({ target: { id: "bot", memberLimitPerHour: 2.5 } }),
      JSON.stringify({ target: { id: "bot", memberLimitPerHour: "10" } }),
      JSON.stringify({ target: { id: "bot", memberLimitPerHour: 1001 } }),
    ].map(async (body) => {
      const response = await patch(body);
      return [response.status, (await response.json()).error];
    }),
  );
  expect(answers).toEqual([
    [404, "not_found"],
    [400, "refused_here"],
    [400, "refused_here"],
    [400, "refused_here"],
    [400, "refused_here"],
    [400, "refused_here"],
    [400, "refused_here"],
    [400, "refused_here"],
    [400, "refused_here"],
  ]);
  expect(
    readRelayStore().relays.find((relay) => relay.id === "route_relay")?.targets[0]
      ?.concurrency,
  ).toBe(1);
  // The member limit takes a whole number up to 1000, or null for no limit.
  for (const value of [0, 25, null]) {
    expect((await patch(JSON.stringify({ target: { id: "bot", memberLimitPerHour: value } }))).status).toBe(200);
    expect(readRelayStore().relays.find((relay) => relay.id === "route_relay")?.targets[0]?.memberLimitPerHour).toBe(value);
  }
  const untouched = readRelayStore().relays.find((relay) => relay.id === "route_relay")!.targets[0]!;
  expect(Object.hasOwn(untouched, "ownerTier")).toBe(false);
  for (const value of ["true", 1, null, true, false]) {
    const response = await patch(JSON.stringify({ target: { id: "bot", ownerTier: value } }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("refused_here");
  }
  expect(readRelayStore().relays.find((relay) => relay.id === "route_relay")!.targets[0]).not.toHaveProperty("ownerTier");
  const cloud = await patch(JSON.stringify({ target: { id: "bot", engine: "codex-cloud", model: "gpt-6.1-sol", cloudEnvironmentId: "answer-env" } }));
  expect(cloud.status).toBe(200);
  expect((await cloud.json()).relay.targets[0]).toMatchObject({ engine: "codex-cloud", model: "gpt-6.1-sol", cloudEnvironmentId: "answer-env" });
  expect((await patch(JSON.stringify({ target: { id: "bot", cloudEnvironmentId: 42 } }))).status).toBe(400);
});
test("routing materialises the old grant at its original project before changing the target", async () => {
  const { PATCH } = await import("./relays/[id]/route");
  const { readRelayStore, updateRelayStore } = await import("@/lib/externalRelay/store");
  const { elevatedRequesterFor } = await import("@/lib/externalRelay/profile");
  const { trustedRequesterAuditFile } = await import("@/lib/externalRelay/trustedRequesterStore");
  const { requestSchema } = await import("@/lib/externalRelay/protocol");
  const { contextRequest } = await import("@/lib/externalRelay/request.fixture");
  const { startTestRelay } = await import("@/lib/externalRelay/testRelay");
  const service = await startTestRelay(req => req.url === "/v1/targets"
    ? { body: { targets: [{ target_id: "target_1", name: "Target", answered_by: "install", fallback: "none" }] } }
    : { status: 404 });
  const relayId = "routing_legacy";
  const patch = (project: string) => PATCH(new NextRequest(`${origin}/api/external-relay/relays/${relayId}`, {
    method: "PATCH", headers: { ...operator(), "content-type": "application/json" },
    body: JSON.stringify({ target: { id: "target_1", project } }),
  }), { params: Promise.resolve({ id: relayId }) });
  const threshold = "2026-09-28T12:00:00Z";
  updateRelayStore(store => ({ ...store, relays: [...store.relays, { id: relayId, origin: service.origin, api_base: `${service.origin}/v1`,
    name: "Relay", description: "", credential: "fixture", paused: false, pairedAt: threshold,
    limits: { max_response_bytes: 65536, max_wait_s: 5, max_answer_chars: 20 },
    owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    targets: [{ id: "target_1", name: "Target", answered_by: "install", fallback: "none", enabled: true,
      engine: "codex", model: "gpt-6-sol", effort: null, project: "dir-old", concurrency: 1, hardCapMinutes: 1, ownerTier: true }],
  }] }));
  try {
    const request = requestSchema.parse({ ...contextRequest, input: { ...contextRequest.input,
      requester: { ...contextRequest.input.requester, is_owner: true } } });
    const current = () => readRelayStore().relays.find(relay => relay.id === relayId)!;
    const eligible = () => elevatedRequesterFor(current(), current().targets[0]!, request, [current()]);
    const settings = async () => {
      const response = await GET(new NextRequest(`${origin}/api/external-relay`, local()));
      expect(response.status).toBe(200);
      const { relays } = await response.json();
      const target = relays.find((relay: { id: string }) => relay.id === relayId).targets[0];
      expect(target).not.toHaveProperty("requesters");
      expect(target).not.toHaveProperty("ownerTier");
      return target.grantStatus;
    };
    expect(eligible()).toBeTruthy();
    expect(await settings()).toBe("active");
    expect(current().targets[0]?.ownerTier).toBe(true);
    const suspended = await patch("dir-new");
    expect(suspended.status).toBe(200);
    expect((await suspended.json()).relay.targets[0].grantStatus).toBe("suspended");
    expect(await settings()).toBe("suspended");
    expect(current().targets[0]?.requesters?.entries[0]).toMatchObject({ source: "earlier-switch", project: "dir-old" });
    expect(eligible()).toBeNull();
    const restored = await patch("dir-old");
    expect(restored.status).toBe(200);
    expect((await restored.json()).relay.targets[0].grantStatus).toBe("active");
    expect(await settings()).toBe("active");
    expect(eligible()?.entry.id).toBe("earlier-switch-target_1");
    const rows = fs.readFileSync(trustedRequesterAuditFile(), "utf8").trim().split("\n").map(row => JSON.parse(row));
    expect(rows.filter(row => row.relay === relayId)).toMatchObject([{ action: "earlier-switch", project: "dir-old" }]);
  } finally {
    updateRelayStore(store => ({ ...store, relays: store.relays.filter(relay => relay.id !== relayId) }));
    await service.close();
  }
});

test("recent answers and one exchange are read-only reads for the operator alone", async () => {
  const { answerRecorder } = await import("@/lib/externalRelay/answers");
  const list = await import("./relays/[id]/targets/[targetId]/answers/route");
  const one = await import("./relays/[id]/targets/[targetId]/answers/[requestId]/route");
  const recorder = answerRecorder({
    requestId: "rq_route",
    relayId: "route_relay",
    targetId: "bot",
    targetName: "Bot",
    claimedAt: null,
    input: { conversation: [{ id: "m1", text: "When is the meetup?" }], respond_to: "m1", request_text: null },
  })!;
  recorder.begin("claude", "opus", { webSearch: true });
  recorder.finish({ outcome: "answered", answer: { action: "reply", text: "Thursday.", reply_to: "m1" }, delivery: "accepted" });
  const params = (extra: Record<string, string> = {}) => ({ params: Promise.resolve({ id: "route_relay", targetId: "bot", requestId: "rq_route", ...extra }) });
  const url = `${origin}/api/external-relay/relays/route_relay/targets/bot/answers`;
  const listed = await list.GET(new NextRequest(url, local()), params());
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({
    retentionDays: 30,
    answers: [{ requestId: "rq_route", outcome: "answered", request: "When is the meetup?", answer: "Thursday." }],
  });
  const shown = await one.GET(new NextRequest(`${url}/rq_route`, local()), params());
  expect(shown.status).toBe(200);
  expect((await shown.json()).answer).toMatchObject({ requestId: "rq_route", engine: "claude", input: { respond_to: "m1" } });
  expect((await one.GET(new NextRequest(`${url}/rq_none`, local()), params({ requestId: "rq_none" }))).status).toBe(404);
  const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
  const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
  setCallerConversationResolverForTests((digest) => (digest ? "agent" : null));
  try {
    const headers = { origin, host: "127.0.0.1:8899", [VIEWER_SPAWN_CAPABILITY_HEADER]: "A".repeat(43) };
    expect((await list.GET(new NextRequest(url, { headers }), params())).status).toBe(403);
    expect((await one.GET(new NextRequest(`${url}/rq_route`, { headers }), params())).status).toBe(403);
  } finally {
    setCallerConversationResolverForTests(null);
  }
});
test("status offers each designated project as a relay target's project, by its name and without the Legatus seat", async () => {
  const seats = await import("@/lib/orchestrator/seats");
  const { legatusProjectKey } = await import("@/lib/projects/serviceProject");
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  expect(persistProjectAliases([
    { source: "project-beacon", target: "project-beacon", displayName: "Beacon" },
    { source: "project-atlas", target: "project-atlas", displayName: "Atlas" },
  ])).toBe(true);
  const seat = (project: string) => ({ project, conversationId: `conversation_${project}`, seatEpoch: 1 }) as unknown as ReturnType<typeof seats.activeOrchestratorSeats>[number];
  const active = spyOn(seats, "activeOrchestratorSeats").mockReturnValue([seat("project-beacon"), seat("project-atlas"), seat(legatusProjectKey("install-fixture"))]);
  try {
    const response = await GET(new NextRequest(`${origin}/api/external-relay`, local()));
    expect(response.status).toBe(200);
    expect((await response.json()).projects).toEqual([
      { project: "project-atlas", label: "Atlas" },
      { project: "project-beacon", label: "Beacon" },
    ]);
  } finally { active.mockRestore(); }
});
test("status reads a target's stored project under the key the project has since moved to", async () => {
  const { readRelayStore, updateRelayStore, newTargetSettings } = await import("@/lib/externalRelay/store");
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  expect(persistProjectAliases([{ source: "project-earlier", target: "project-moved", displayName: "Moved" }])).toBe(true);
  const original = readRelayStore();
  const settings = { ...newTargetSettings({ target_id: "moved_target", name: "Moved target", answered_by: "service", fallback: "service" }), project: "project-earlier" };
  updateRelayStore(store => ({ ...store, pending: [], relays: [{ id: "moved_relay", origin, api_base: `${origin}/v1`, name: "Test", description: "",
    credential: "secret_credential", owner: { namespace: "test", id: "owner", display_name: "Owner", handle: null }, pairedAt: "2026-11-30T09:00:00.000Z", paused: true,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 }, targets: [settings] }] }));
  try {
    const response = await GET(new NextRequest(`${origin}/api/external-relay`, local()));
    expect(response.status).toBe(200);
    expect((await response.json()).relays[0].targets).toMatchObject([{ id: "moved_target", project: "project-moved" }]);
    expect(readRelayStore().relays[0]!.targets[0]!.project).toBe("project-earlier");
  } finally { updateRelayStore(() => original); }
});
