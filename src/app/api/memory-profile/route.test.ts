import fs from "node:fs";
import path from "node:path";
import { expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { selfFile } from "@/lib/links/self";
import { ProfileRepository } from "@/lib/memory/localProfile/repository";
import { leaveSeatLessons, roleMemoryCollection } from "@/lib/memory/roleStore";
import { inProfileInstall } from "@/lib/memory/localProfile/install.fixture";
import { claimInstall, createInvite, redeemJoin } from "@/lib/team/members";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { GET, POST } from "./route";
import { GET as rules } from "./rules/route";
import { GET as history } from "./history/route";
import { GET as conflicts, POST as resolve } from "./conflicts/route";
import { POST as download } from "./export/route";
import { GET as publicationStatus, POST as publication } from "./publication/route";

const origin = "http://127.0.0.1:8898";
const create = { action: "create", name: "Tile boxes", language: "en" };
function request(headers: Record<string, string>, method = "GET", body?: unknown, suffix = "") {
  return new NextRequest(origin + "/api/memory-profile" + suffix, { method,
    headers: { host: "127.0.0.1:8898", origin, "sec-fetch-site": "same-origin", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

test("every operation checks the caller before reading or creating a private profile", () => inProfileInstall(async () => {
  resetTeamStoreForTests();
  try {
    const store = teamStore();
    const claimed = claimInstall(store, "Tile owner", { surface: "desktop", browser: "chrome" });
    const member = redeemJoin(store, createInvite(store, claimed.member, null).code, "Tile reader", { surface: "phone", browser: "safari" });
    const page = { cookie: MEMBER_COOKIE + "=" + claimed.cookie };
    const denied: Record<string, string>[] = [
      {}, { cookie: MEMBER_COOKIE + "=" + member.cookie }, { ...page, ...internalServiceHeaders("mcp") },
      { ...page, "x-llv-spawn-capability": "A".repeat(43) },
      { ...page, origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" },
      { ...page, origin: "http://127.0.0.1:8899" },
    ];
    const check = async () => {
      for (const headers of denied) {
        for (const response of [
          await conflicts(request(headers, "GET", undefined, "/conflicts")),
          await resolve(request(headers, "POST", { id: "r_" + "1".repeat(16), choice: "remote", review: "a".repeat(64) }, "/conflicts")),
          await rules(request(headers, "GET", undefined, "/rules?kind=excluded")),
          await GET(request(headers)), await history(request(headers, "GET", undefined, "/history")),
          await download(request(headers, "POST", undefined, "/export")), await POST(request(headers, "POST", create)),
          await publicationStatus(request(headers, "GET", undefined, "/publication")),
          ...await Promise.all(["clean", "drop", "publish", "stop"].map(action =>
            publication(request(headers, "POST", { action, review: "b".repeat(32), hash: "a".repeat(64) }, "/publication")))),
          await POST(request(headers, "POST", { action: "record" })),
          await POST(request(headers, "POST", { action: "bind", url: "https://tiles.invalid/tray" })),
          await POST(request(headers, "POST", { action: "sync" })),
          await POST(request(headers, "POST", { action: "unbind" })),
          await POST(request(headers, "POST", { action: "acknowledge", id: "r_" + "1".repeat(16), review: "a".repeat(64) })),
          await POST(request(headers, "POST", { action: "exclude", id: "r_" + "1".repeat(16), excluded: true })),
        ]) {
          expect(response.status).toBe(403);
          expect(await response.text()).not.toContain("Tile boxes");
        }
      }
    };
    await check();
    expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "profiles"))).toBe(false);
    expect((await POST(request(page, "POST", create))).status).toBe(201);
    await check();
    expect((await (await GET(request(page))).json()).profile).toMatchObject({ commitCount: 1, excluded: [] });
  } finally { resetTeamStoreForTests(); }
}), 60_000);

test("a solo page can create, record, page history and download the last recorded profile", () => inProfileInstall(async () => {
  const page = { cookie: "llv_operator=" + soloBrowserSession() };
  expect(await (await GET(request(page))).json()).toMatchObject({ state: "none", profile: null });
  expect((await history(request(page))).status).toBe(404);
  expect((await download(request(page, "POST"))).status).toBe(404);
  for (const body of [null, { ...create, language: "invalid" }, { ...create, remote: "remote" }, { action: "exclude", excluded: "false" }]) {
    expect((await POST(request(page, "POST", body))).status).toBe(400);
  }
  const first = await POST(request(page, "POST", create));
  expect(first.status).toBe(201);
  const panel = await first.json();
  expect(panel).toMatchObject({ state: "local", profile: { name: "Tile boxes", visibility: "private", storage: { kind: "local" }, dirty: false } });
  expect((await POST(request(page, "POST", create))).status).toBe(409);
  const recorded = await POST(request(page, "POST", { action: "record" }));
  expect((await recorded.json()).profile.base).toBe(panel.profile.base);
  const historyPage = await history(request(page));
  expect(await historyPage.json()).toMatchObject({ commits: [{ commit: panel.profile.base }], nextCursor: null });
  expect((await history(request(page, "GET", undefined, "/history?cursor=invalid"))).status).toBe(400);
  expect((await rules(request(page, "GET", undefined, "/rules?kind=other"))).status).toBe(400);
  expect(await (await rules(request(page, "GET", undefined, "/rules?kind=heldBack"))).json()).toEqual({ items: [], nextCursor: null });
  const result = await download(request(page, "POST"));
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.get("content-disposition")).toContain(".bundle");
  expect(Buffer.from(await result.arrayBuffer()).subarray(0, 8).toString()).toBe("# v2 git");
}));

test("an authenticated owner can record and download at the saved HTTPS address behind an HTTP proxy", () => inProfileInstall(async () => {
  const address = new URL("https://board.example.test:8443");
  const saved = { host: process.env.LLV_PUBLIC_HOST, origin: process.env.LLV_PUBLIC_ORIGIN, token: process.env.LLV_TOKEN };
  try {
    delete process.env.LLV_PUBLIC_ORIGIN;
    process.env.LLV_PUBLIC_HOST = address.hostname;
    process.env.LLV_TOKEN = "fixture";
    fs.mkdirSync(path.dirname(selfFile()), { recursive: true });
    fs.writeFileSync(selfFile(), JSON.stringify({ v: 1, installId: "fixture", label: "Tiles", publicUrl: address.origin }));
    const page = { cookie: "llv_operator=" + soloBrowserSession(), host: address.host, origin: address.origin };
    for (const headers of [{ ...page, origin: "https://elsewhere.example" }, { ...page, origin: "https://" + address.hostname },
      { ...page, host: address.hostname + ":8444", origin: "https://" + address.hostname + ":8444" },
      { ...page, origin: "http://" + address.host }]) {
      expect((await POST(request(headers, "POST", create))).status).toBe(403);
    }
    expect((await POST(request(page, "POST", create))).status).toBe(201);
    expect((await POST(request(page, "POST", { action: "record" }))).status).toBe(200);
    const result = await download(request(page, "POST"));
    expect(result.status).toBe(200);
    expect(Buffer.from(await result.arrayBuffer()).subarray(0, 8).toString()).toBe("# v2 git");
  } finally {
    for (const [key, value] of Object.entries({ LLV_PUBLIC_HOST: saved.host, LLV_PUBLIC_ORIGIN: saved.origin, LLV_TOKEN: saved.token })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}));

test("the creating page distinguishes pending counts and shows both sides of the first planned commit", () => inProfileInstall(async () => {
  const page = { cookie: "llv_operator=" + soloBrowserSession() };
  const source = { origin: "seat" as const, project: "repo-" + "a".repeat(32), roleId: "orchestrator" as const,
    fixRound: false as const, conversationId: "tile-arranger" };
  const now = "2026-01-01T12:00:00.000Z";
  leaveSeatLessons({ source, now, lessons: [
    { scope: "machine", rule: "Place the sample circle in the round tray.", why: "The circle fits the marked opening." },
  ] });
  const id = leaveSeatLessons({ source, now, lessons: [
    { scope: "project", rule: "Store the example triangles in pairs.", why: "Each pair has matching marks." },
  ] }).left[0].id;
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const row = tx.get("r:" + id);
    if (row?.kind !== "rule") throw new Error("missing fixture rule");
    tx.put({ ...row, hints: ["email_address"] });
  });
  const init = ProfileRepository.prototype.initialize;
  const commit = ProfileRepository.prototype.commit;
  const pending = spyOn(ProfileRepository.prototype, "initialize").mockImplementationOnce(async function (this: ProfileRepository) {
    expect(await (await GET(request(page))).json()).toMatchObject({ state: "creating", profile: { ruleCount: null, heldBackCount: null } });
    await init.call(this);
  });
  const planned = spyOn(ProfileRepository.prototype, "commit").mockImplementationOnce(async function (this: ProfileRepository, ...args) {
    expect(await (await GET(request(page))).json()).toMatchObject({ state: "creating",
      profile: { ruleCount: 1, heldBackCount: 1, heldBack: [{ id, reason: "privacy_hint" }] } });
    return commit.apply(this, args);
  });
  try {
    expect((await POST(request(page, "POST", create))).status).toBe(201);
    expect(planned).toHaveBeenCalledTimes(1);
    const list = await (await rules(request(page, "GET", undefined, "/rules?kind=heldBack"))).json();
    const action = { action: "acknowledge", id, review: list.items[0].review };
    expect((await POST(request(page, "POST", { ...action, review: "a".repeat(64) }))).status).toBe(409);
    expect((await POST(request(page, "POST", action))).status).toBe(200);
    expect(await (await POST(request(page, "POST", { action: "record" }))).json()).toMatchObject({ profile: { ruleCount: 2, heldBackCount: 0 } });
  } finally { pending.mockRestore(); planned.mockRestore(); }
}));

test("a rule held for a privacy hint and also stopped stays in both lists, and reading it never adds it", () => inProfileInstall(async () => {
  const page = { cookie: "llv_operator=" + soloBrowserSession() };
  const source = { origin: "seat" as const, project: "repo-" + "b".repeat(32), roleId: "orchestrator" as const,
    fixRound: false as const, conversationId: "tile-sorter" };
  const now = "2026-01-01T12:00:00.000Z";
  leaveSeatLessons({ source, now, lessons: [{ scope: "machine", rule: "Keep the sample squares face up.", why: "Their marks stay readable." }] });
  const id = leaveSeatLessons({ source, now, lessons: [
    { scope: "project", rule: "Label the example hexagons by colour.", why: "The colours repeat." },
  ] }).left[0].id;
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const row = tx.get("r:" + id);
    if (row?.kind !== "rule") throw new Error("missing fixture rule");
    tx.put({ ...row, hints: ["email_address"] });
  });
  expect((await POST(request(page, "POST", create))).status).toBe(201);
  expect((await POST(request(page, "POST", { action: "exclude", id, excluded: true }))).status).toBe(200);
  const recorded = await (await POST(request(page, "POST", { action: "record" }))).json();
  /* What the held-back page is drawn from: the stop and the hold on the same rule. */
  expect(recorded.profile).toMatchObject({ ruleCount: 1, excluded: [id], heldBack: [{ id, reason: "privacy_hint" }] });
  const list = await (await rules(request(page, "GET", undefined, "/rules?kind=heldBack"))).json();
  expect(list.items).toMatchObject([{ id, reason: "privacy_hint", acknowledged: false }]);
  expect(await (await rules(request(page, "GET", undefined, "/rules?kind=excluded"))).json()).toMatchObject({ items: [{ id, reason: "excluded" }] });
  /* Reading it clears the hold and the stop still keeps it out, which is why the page offers no tick for it. */
  expect((await POST(request(page, "POST", { action: "acknowledge", id, review: list.items[0].review }))).status).toBe(200);
  expect((await (await POST(request(page, "POST", { action: "record" }))).json()).profile).toMatchObject({ ruleCount: 1, excluded: [id], heldBack: [] });
}));

test("only the reviewing owner's page can exchange a current approval for a public bundle", () => inProfileInstall(async () => {
  resetTeamStoreForTests();
  try {
    const store = teamStore();
    const owner = claimInstall(store, "Tile owner", { surface: "desktop", browser: "chrome" });
    const reader = redeemJoin(store, createInvite(store, owner.member, null).code, "Tile reader", { surface: "phone", browser: "safari" });
    const page = { cookie: MEMBER_COOKIE + "=" + owner.cookie };
    const text = "Sort the square samples by shape.";
    leaveSeatLessons({ source: { origin: "seat", project: "repo-" + "c".repeat(32), roleId: "orchestrator",
      fixRound: false, conversationId: "sort-samples" }, now: "2026-01-01T00:00:00.000Z",
      lessons: [{ scope: "machine", rule: text, why: "The shapes have separate trays." }] });
    expect((await POST(request(page, "POST", create))).status).toBe(201);
    const models = await import("@/lib/memory/profileModel");
    const fixture = spyOn(models, "prepareJsonCaller").mockResolvedValue(async () => ({
      model: "fixture", durationMs: 0, inputTokens: 0, outputTokens: 0,
      answer: { rows: [{ number: 1, disposition: "keep", target: "machine", text, reason: "General practice." }] },
    }));
    try {
      const post = (headers: Record<string, string>, body: unknown) => publication(request(headers, "POST", body, "/publication"));
      const response = await post(page, { action: "clean", license: "MIT", target: { kind: "file" } });
      expect(response.status).toBe(200);
      const diff = await response.json();
      expect(diff.rows).toMatchObject([{ publicText: text }]);
      const approval = { action: "publish", review: diff.review, hash: diff.hash };
      expect((await post(page, { ...approval, target: { kind: "file" } })).status).toBe(400);
      expect((await post(page, { ...approval, hash: "0".repeat(64) })).status).toBe(409);
      const denials: Record<string, string>[] = [{ cookie: MEMBER_COOKIE + "=" + reader.cookie }, { ...page, ...internalServiceHeaders("mcp") },
        { ...page, "x-llv-spawn-capability": "B".repeat(43) }, { ...page, origin: "https://elsewhere.example" }];
      for (const denied of denials) {
        expect((await post(denied, approval)).status).toBe(403);
      }
      const accepted = await post(page, approval);
      expect(accepted.headers.get("content-type")).toBe("application/octet-stream");
      expect(Buffer.from(await accepted.arrayBuffer()).subarray(0, 8).toString()).toBe("# v2 git");
      expect((await post(page, approval)).status).toBe(409);
    } finally { fixture.mockRestore(); }
  } finally { resetTeamStoreForTests(); }
}), 60_000);
