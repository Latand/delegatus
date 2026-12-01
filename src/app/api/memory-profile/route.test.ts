import fs from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { inProfileInstall } from "@/lib/memory/localProfile/install.fixture";
import { claimInstall, createInvite, redeemJoin } from "@/lib/team/members";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { GET, POST } from "./route";
import { GET as rules } from "./rules/route";
import { GET as history } from "./history/route";
import { POST as download } from "./export/route";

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
          await rules(request(headers, "GET", undefined, "/rules?kind=excluded")),
          await GET(request(headers)), await history(request(headers, "GET", undefined, "/history")),
          await download(request(headers, "POST", undefined, "/export")), await POST(request(headers, "POST", create)),
          await POST(request(headers, "POST", { action: "record" })),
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
