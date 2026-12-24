import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle } from "@/test-helpers/onboardingDom";

/*
 * The Project step's commit email checkbox, driven through the real operator
 * settings route over a sandboxed state directory: unticked on a fresh install
 * and on an existing one that never chose, ticking persists the opt-in and
 * names the GitHub account behind the noreply address, unticking persists the
 * opt-out, a refused write shows what is stored, and a team member, whose
 * settings read the server refuses, gets no row.
 */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-commit-email-option-"));
const ORIGINAL_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = SANDBOX;
afterAll(() => {
  if (ORIGINAL_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = ORIGINAL_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

const harness = installOnboardingDom();
installActEnv();
const { createRoot } = await import("react-dom/client");
const { NextRequest } = await import("next/server");
const { setLocale, translate } = await import("@/lib/i18n");
const forgeCommitAccount = await import("@/lib/git/forgeCommitAccount");
const { commitEmailProtectionEnabled, readOperatorSettings, updateOperatorSettings } = await import("@/lib/operator/settings");
const { fixtureForgeAccount, seedForgeCommitAccount } = await import("@/test-helpers/forgeCommitAccount");
const { GET, PUT } = await import("@/app/api/operator/settings/route");
const { CommitEmailOption } = await import("./CommitEmailOption");

const ORIGIN = "http://127.0.0.1:8898";
const SETTINGS_FILE = path.join(SANDBOX, "operator-settings.json");
const ACCOUNT_FILE = path.join(SANDBOX, "forge-commit-account.json");

/* The GitHub CLI is never run: a refresh finds the account file the test seeded, or none. */
const refresh = spyOn(forgeCommitAccount, "resolveForgeCommitAccount").mockImplementation(async () => (fs.existsSync(ACCOUNT_FILE) ? fixtureForgeAccount : null) as never);

type Mode = { refuseWrites?: boolean; member?: boolean };
function routeToServer(mode: Mode = {}) {
  harness.setRoute((url, init) => {
    if (!url.startsWith("/api/operator/settings")) return undefined;
    if (mode.member) return jsonResponse({ error: "owner only" }, 403);
    if (init?.method === "PUT") {
      if (mode.refuseWrites) return jsonResponse({ error: "INTERNAL_ERROR" }, 500);
      return PUT(new NextRequest(`${ORIGIN}${url}`, { method: "PUT", headers: { "content-type": "application/json", origin: ORIGIN, host: "127.0.0.1:8898" }, body: String(init.body) }));
    }
    return GET(new NextRequest(`${ORIGIN}${url}`));
  });
}

let mounted: { root: Root; host: HTMLDivElement } | null = null;
afterEach(async () => {
  if (mounted) {
    const { root, host } = mounted;
    await act(async () => root.unmount());
    host.remove();
    mounted = null;
  }
  fs.rmSync(SETTINGS_FILE, { force: true });
  fs.rmSync(ACCOUNT_FILE, { force: true });
  refresh.mockClear();
  setLocale("en");
});

async function mount(): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<CommitEmailOption />));
  await act(async () => settle());
  return host;
}

const box = (host: HTMLElement) => host.querySelector<HTMLButtonElement>("[data-onboarding-commit-email-toggle]");
const account = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-onboarding-commit-account]");
const click = async (element: HTMLElement | null) => {
  expect(element).toBeTruthy();
  await act(async () => element!.click());
  await act(async () => settle(12));
};

for (const locale of ["en", "uk"] as const) {
  test(`${locale}: a fresh install shows the box unticked; ticking stores the opt-in and names the account, unticking stores the opt-out`, async () => {
    setLocale(locale);
    seedForgeCommitAccount(SANDBOX);
    routeToServer();
    const host = await mount();
    expect(box(host)?.getAttribute("role")).toBe("checkbox");
    expect(box(host)?.textContent).toContain(translate(locale, "onboarding.project.commitEmail"));
    expect(box(host)?.getAttribute("aria-checked")).toBe("false");
    expect(document.getElementById(box(host)!.getAttribute("aria-labelledby")!)?.textContent).toBe(translate(locale, "onboarding.project.commitEmail"));
    expect(document.getElementById(box(host)!.getAttribute("aria-describedby")!)?.textContent).toBe(translate(locale, "onboarding.project.commitEmailHint"));
    expect(account(host)).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(readOperatorSettings().protectCommitEmail).toBeNull();

    await click(box(host));
    expect(commitEmailProtectionEnabled()).toBe(true);
    expect(box(host)?.getAttribute("aria-checked")).toBe("true");
    expect(account(host)?.dataset.onboardingCommitAccount).toBe("resolved");
    expect(account(host)?.textContent).toBe(translate(locale, "settings.privacy.commitAccountResolved", { login: fixtureForgeAccount.login }));
    expect(refresh).toHaveBeenCalledWith({ forceRefresh: true });
    expect(harness.calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([{ protectCommitEmail: true }]);

    await click(box(host));
    expect(readOperatorSettings().protectCommitEmail?.value).toBe(false);
    expect(commitEmailProtectionEnabled()).toBe(false);
    expect(box(host)?.getAttribute("aria-checked")).toBe("false");
    expect(account(host)).toBeNull();
  });
}

test("ticked with no GitHub account signed in, the row says how to sign in", async () => {
  routeToServer();
  const host = await mount();
  await click(box(host));
  expect(commitEmailProtectionEnabled()).toBe(true);
  expect(account(host)?.dataset.onboardingCommitAccount).toBe("unresolved");
  expect(account(host)?.textContent).toContain("gh auth login --hostname github.com");
});

test("an existing install that never chose reads unticked, and a stored opt-in reads ticked on the next opening", async () => {
  updateOperatorSettings({ locale: "uk", source: "chosen", commitAttribution: false });
  routeToServer();
  let host = await mount();
  expect(box(host)?.getAttribute("aria-checked")).toBe("false");
  expect(commitEmailProtectionEnabled()).toBe(false);
  await click(box(host));
  await act(async () => mounted!.root.unmount());
  host.remove();
  mounted = null;

  host = await mount();
  expect(box(host)?.getAttribute("aria-checked")).toBe("true");
  /* The other settings the install held are kept beside the opt-in. */
  expect(readOperatorSettings()).toMatchObject({ locale: { value: "uk" }, commitAttribution: { value: false }, protectCommitEmail: { value: true } });
});

test("a write the server does not keep says so and shows what is stored", async () => {
  routeToServer({ refuseWrites: true });
  const host = await mount();
  await click(box(host));
  expect(host.querySelector("[role=alert]")?.textContent).toBe(translate("en", "onboarding.project.commitEmailError"));
  expect(box(host)?.getAttribute("aria-checked")).toBe("false");
  expect(box(host)?.disabled).toBe(false);
  expect(commitEmailProtectionEnabled()).toBe(false);
});

test("a team member, whose settings read is refused, gets no row and writes nothing", async () => {
  routeToServer({ member: true });
  const host = await mount();
  expect(host.querySelector("[data-onboarding-commit-email]")).toBeNull();
  expect(harness.calls.map((call) => call.method)).toEqual(["GET"]);
});
