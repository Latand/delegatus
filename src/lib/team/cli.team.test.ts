import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runTeamCommand } from "../../../bin/team.mjs";

import { configuredPublicOrigin } from "@/lib/publicOrigin";
import { claimInstall, createInvite, redeemJoin } from "./members";
import { verifySessionValue } from "./sessions";
import { resetTeamStoreForTests, teamStore } from "./store";

/*
 * `delegatus team recover` and `revoke-sessions` (sign-in-and-team §5.5).
 * The command is plain `.mjs` and writes the store's tables itself, so this
 * test makes the store with the TypeScript module, runs the command against
 * it, and redeems the link it printed through the module's own join code.
 */

const DESKTOP = { surface: "desktop" as const, browser: "chrome" as const };
let stateDir = "";
const previousStateDir = process.env.LLV_STATE_DIR;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-team-cli-"));
  process.env.LLV_STATE_DIR = stateDir;
  resetTeamStoreForTests();
});

afterEach(() => {
  resetTeamStoreForTests();
  process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await runTeamCommand(args, { stateDirectory: stateDir, port: 8898, env, log: (line: string) => lines.push(line) });
  return { code, out: lines.join("\n") };
}

describe("delegatus team", () => {
  test("recover prints a one-time link that signs its browser in as the owner", async () => {
    const mira = claimInstall(teamStore(), "Mira", DESKTOP).member;
    const { code, out } = await run(["recover", "--origin", "https://dev.example.net:8443"], { LLV_TOKEN: "k".repeat(43) });
    expect(code).toBe(0);
    expect(out).toContain("sign in as Mira");
    const url = new URL(out.match(/https:\/\/\S+/)![0]);
    expect(url.origin).toBe("https://dev.example.net:8443");
    expect(url.searchParams.get("k")).toBe("k".repeat(43));
    const joinCode = url.pathname.split("/").pop()!;
    const recovered = redeemJoin(teamStore(), joinCode, undefined, DESKTOP);
    expect(recovered.member.id).toBe(mira.id);
    expect(recovered.session.method).toBe("recovery");
    expect(() => redeemJoin(teamStore(), joinCode, undefined, DESKTOP)).toThrow();
  });

  test("recover uses the public origin the Viewer admits, and refuses the same values", async () => {
    claimInstall(teamStore(), "Mira", DESKTOP);
    const saved = { token: process.env.LLV_TOKEN, origin: process.env.LLV_PUBLIC_ORIGIN };
    const LLV_TS_URL = "https://box.tailnet.example/?k=test";
    const printed = async (env: Record<string, string>, args: string[] = []) => new URL((await run(["recover", ...args], env)).out.match(/https?:\/\/\S+/)![0]).origin;
    try {
      for (const value of ["https://viewer.example.net:8443", "https://viewer.example.net/", "http://viewer.example.net", "https://127.0.0.1",
        "https://device.localhost", "https://viewer.example.net/path", "https://viewer.example.net?query=1", "invalid"]) {
        for (const token of ["k".repeat(43), ""]) {
          const env = { LLV_TOKEN: token, LLV_PUBLIC_ORIGIN: value, LLV_TS_URL };
          process.env.LLV_TOKEN = token;
          process.env.LLV_PUBLIC_ORIGIN = value;
          expect(await printed(env), `${value} ${token ? "key" : "no key"}`).toBe(configuredPublicOrigin()?.origin ?? "https://box.tailnet.example");
        }
      }
      expect(await printed({ LLV_TOKEN: "k", LLV_PUBLIC_ORIGIN: "https://viewer.example.net" }, ["--origin", "https://other.example.net"])).toBe("https://other.example.net");
      expect(await printed({})).toBe("http://127.0.0.1:8898");
    } finally {
      if (saved.token === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = saved.token;
      if (saved.origin === undefined) delete process.env.LLV_PUBLIC_ORIGIN; else process.env.LLV_PUBLIC_ORIGIN = saved.origin;
    }
  });

  test("revoke-sessions signs everyone out everywhere", async () => {
    const store = teamStore();
    const mira = claimInstall(store, "Mira", DESKTOP);
    const oleh = redeemJoin(store, createInvite(store, mira.member, null).code, "Oleh", DESKTOP);
    const { code, out } = await run(["revoke-sessions"]);
    expect(code).toBe(0);
    expect(out).toContain("Signed out 2 session(s)");
    expect(verifySessionValue(store, mira.cookie)).toBeNull();
    expect(verifySessionValue(store, oleh.cookie)).toBeNull();
  });

  test("an install without a team has nothing to recover and gets no file", async () => {
    const { code, out } = await run(["recover"]);
    expect(code).toBe(1);
    expect(out).toContain("no team");
    expect(fs.existsSync(path.join(stateDir, "team", "team.sqlite"))).toBe(false);
  });

  test("an unknown command prints the usage", async () => {
    expect((await run(["frobnicate"])).code).toBe(2);
    expect((await run([])).out).toContain("delegatus team recover");
  });
});

test("only a fresh host sign-in grants solo linking, even after bearer navigation", async () => {
  const { NextRequest } = await import("next/server");
  const { proxy } = await import("@/proxy");
  const { POST } = await import("@/app/api/links/owner/route");
  const { linkOwner, LINK_OWNER_COOKIE } = await import("@/lib/links/browser");
  const prior = process.env.LLV_TOKEN;
  const site = "http://127.0.0.1:8898";
  process.env.LLV_TOKEN = "key";
  try {
    const { code, out } = await run(["link-owner"]);
    expect(code).toBe(0);
    const proof = new URL(out.match(/http:\/\/\S+/)![0]).hash.slice(7);
    const host = new URL(site).host;
    const nav = proxy(new NextRequest(site, { headers: { host, authorization: "Bearer key", accept: "text/html" } }));
    const normal = nav.cookies.get("llv_operator")?.value;
    expect(Boolean(normal)).toBe(true);
    const req = (session: string, value = proof, origin = site) => new NextRequest(site + "/api/links/owner", {
      method: "POST", headers: { host, origin, cookie: "llv_auth=key; llv_operator=" + normal + "; " + LINK_OWNER_COOKIE + "=" + session },
      body: JSON.stringify(value),
    });
    expect(linkOwner(req(normal!))).toBeNull();
    expect((await POST(req("", proof, "https://other.example.test"))).status).toBe(403);
    expect((await POST(req("", "x".repeat(43)))).status).toBe(403);
    const signed = await POST(req(""));
    expect(signed.status).toBe(200);
    expect((await POST(req(""))).status).toBe(403);
    const session = signed.cookies.get(LINK_OWNER_COOKIE)!.value;
    expect(Boolean(linkOwner(req(session)))).toBe(true);
    process.env.LLV_TOKEN = "rotated";
    expect(linkOwner(req(session))).toBeNull();
    expect((await run(["link-owner", "--origin", "http://public.example.test"])).code).toBe(2);
  } finally {
    if (prior === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = prior;
  }
});
