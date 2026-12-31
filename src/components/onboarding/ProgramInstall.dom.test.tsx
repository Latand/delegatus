import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import type { EngineAccountsState } from "@/hooks/useEngineAccounts";
import type { InstallFailure, InstallJobView, InstallOffer, InstallProgram } from "@/lib/agentInstall/sources";
import type { HostPlatform } from "@/lib/onboarding/agentInstallCommands";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle } from "@/test-helpers/onboardingDom";

import type { AntigravityAccount } from "./AntigravityAccount";

/*
 * The install job on the Accounts rows (docs/design/onboarding-v2.md §3.2 and
 * §4.3): Install with the line that says what it will do, the running job with
 * its step, its seconds and Cancel, a failure with its reason, "Try again" and
 * the command to run by hand, and the hosts that hold no button. The routes
 * are answered by this file; no installer runs.
 */

const dom = installOnboardingDom();
installActEnv();
const { useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { EnginesStep } = await import("./EnginesStep");
const { WelcomeStep } = await import("./WelcomeStep");
const { useAgentInstall } = await import("./useAgentInstall");

const NOW = 1_800_000_000;
const BUTTON_HOST: InstallOffer = { mode: "button", reason: null };

function engineState(engine: "claude" | "codex"): EngineAccountsState {
  return {
    engine, accounts: [], hidden: [], active: "", identityVersion: 0, status: "ready", notice: null, challenge: null, mutation: null, migration: null, autoBalance: null,
    refresh: async () => true, add: async () => true, retryNotice: async () => true, select: async () => true, submitLoginCode: async () => true,
    cancelLogin: async () => true, retryLogin: async () => true, remove: async () => true, restore: async () => true, cleanupOrphans: async () => true, copyTerminalCommand: async () => true,
    refreshLimits: async () => true, useResetCredit: async () => true, limitsBusy: null, limitsVersion: 0, removing: null, removal: null, dismissRemoval: () => {},
  } as unknown as EngineAccountsState;
}
const agy: AntigravityAccount = { cli: "missing", auth: "unknown", plan: null, loaded: true, probing: false, inconclusive: false, probe: async () => {}, reload: async () => {} };

const job = (program: InstallProgram, over: Partial<InstallJobView> = {}): InstallJobView => ({
  operationId: `operation-${program}`, program, state: "running", step: "download", elapsedMs: 0, failure: null,
  details: { source: program === "codex" ? "@openai/codex from https://registry.npmjs.org" : `https://${program === "claude" ? "claude.ai" : "antigravity.google/cli"}/install.sh`, folder: "~/.local/bin", sha256: null, log: [] },
  ...over,
});
const failed = (program: InstallProgram, failure: InstallFailure) => job(program, { state: "failed", step: failure.started ? "install" : "download", elapsedMs: 9_000, failure });

/* The server this file plays: what it offers, the jobs it holds, and what each poll of a job answers next. */
let offer: InstallOffer = BUTTON_HOST;
let jobs: Partial<Record<InstallProgram, InstallJobView>> = {};
let polls: Record<string, Array<InstallJobView | 404>> = {};
let refuseStart: { status: number; body: unknown } | null = null;
dom.setRoute((url, init) => {
  const method = init?.method ?? "GET";
  const pathname = new URL(url, "http://127.0.0.1:8898").pathname;
  if (pathname === "/api/accounts/copilot") return jsonResponse({ cli: { present: false, reason: null }, active: "", accounts: [] });
  if (pathname === "/api/accounts/install" && method === "GET") return jsonResponse({ offer, jobs: { claude: jobs.claude ?? null, codex: jobs.codex ?? null, antigravity: jobs.antigravity ?? null } });
  if (pathname === "/api/accounts/install" && method === "POST") {
    if (refuseStart) return jsonResponse(refuseStart.body, refuseStart.status);
    const program = (JSON.parse(String(init?.body)) as { program: InstallProgram }).program;
    jobs[program] = job(program);
    return jsonResponse({ install: jobs[program] }, 202);
  }
  const operation = /^\/api\/accounts\/install\/([^/]+)$/.exec(pathname)?.[1];
  if (!operation) return undefined;
  const held = Object.values(jobs).find((entry) => entry?.operationId === operation);
  if (method === "DELETE") {
    if (!held) return jsonResponse({ code: "not_found" }, 404);
    jobs[held.program] = { ...held, state: "canceled" };
    return jsonResponse({ install: jobs[held.program] });
  }
  const next = polls[operation]?.shift();
  if (next === 404 || (!next && !held)) return jsonResponse({ code: "not_found" }, 404);
  if (next) jobs[next.program] = next;
  return jsonResponse({ install: next ?? held });
});

type Cli = Record<InstallProgram, "found" | "missing">;
const NOTHING: Cli = { claude: "missing", codex: "missing", antigravity: "missing" };
let cli: Cli = { ...NOTHING };
let lookups = 0;
let holdLookup: Promise<void> | null = null;

/** The Accounts step with the install read behind it, as the dialog mounts the two. */
function Step({ platform }: { platform?: HostPlatform }) {
  const [, redraw] = useState(0);
  const install = useAgentInstall(async () => { lookups += 1; await holdLookup; redraw((value) => value + 1); }, 10);
  return <EnginesStep claude={engineState("claude")} codex={engineState("codex")} antigravity={{ ...agy, cli: cli.antigravity }} cli={cli} install={install} now={NOW} platform={platform} onRecheck={() => {}} />;
}

let mounted: { root: Root; host: HTMLDivElement } | null = null;
afterEach(async () => {
  if (mounted) { await act(async () => mounted!.root.unmount()); mounted.host.remove(); mounted = null; }
  offer = BUTTON_HOST; jobs = {}; polls = {}; refuseStart = null; cli = { ...NOTHING }; lookups = 0; holdLookup = null;
  dom.calls.length = 0;
  dom.dom.happyDOM.setURL("http://127.0.0.1:8898/");
});

async function mount(platform?: HostPlatform): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  host.setAttribute("data-settings-scroller", "");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<Step platform={platform} />));
  await act(async () => { await settle(); });
  return host;
}
/** Long enough for the 10 ms poll to have asked and the answer to be drawn. */
const afterPoll = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); await settle(); });
const press = (button: Element | null | undefined) => act(async () => { (button as HTMLButtonElement).click(); await settle(); });

const said = (node: Element | null | undefined) => node?.textContent?.replaceAll(" ", " ") ?? null;
const row = (host: HTMLElement, program: string) => host.querySelector<HTMLElement>(`[data-onboarding-programs] > [data-onboarding-engine=${program}]`)!;
const words = (host: HTMLElement, program: string) => said(row(host, program).querySelector("[data-onboarding-engine-header]"));
const filled = (root: ParentNode) => Array.from(root.querySelectorAll("button")).filter((button) => button.className.split(/\s+/).includes("bg-brand")).map((button) => button.textContent);
const starts = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-onboarding-install-start]"));
const posts = () => dom.calls.filter((call) => call.method === "POST" && call.url.endsWith("/api/accounts/install"));

test("where the host runs the job each missing program holds Install with the line that says what it will do, and the first one is filled", async () => {
  const host = await mount();
  expect(["claude", "codex", "antigravity"].map((program) => row(host, program).getAttribute("data-engine-state"))).toEqual(["missing", "missing", "missing"]);
  expect(["claude", "codex", "antigravity"].map((program) => words(host, program))).toEqual(["Not installed", "Not installed", "Not installed"]);
  expect(starts(host).map((button) => `${button.getAttribute("data-onboarding-install-start")}:${button.textContent}`)).toEqual(["claude:Install", "codex:Install", "antigravity:Install"]);
  expect(Array.from(host.querySelectorAll("[data-onboarding-install-source]")).map(said)).toEqual([
    "Installs from claude.ai into ~/.local/bin",
    "Installs @openai/codex from npm into Delegatus's folder",
    "Installs from antigravity.google into ~/.local/bin",
  ]);
  /* One filled button: the first program that needs an action. */
  expect(filled(host)).toEqual(["Install"]);
  expect(starts(host)[0]!.className).toContain("bg-brand");
  /* What every Install shares is said once, at the end of the step's lead; no row shows a command, so nothing says where to paste one. */
  expect(said(host.querySelector("[data-onboarding-accounts-lead]"))).toBe("Agents run through the programs below, on your own subscriptions. One signed-in account is enough to start. Install runs under your user, without administrator rights.");
  expect(host.querySelector("[data-onboarding-install-command]")).toBeNull();
  expect(host.querySelector("[data-onboarding-recheck-hint]")).toBeNull();
  /* Copilot keeps its instruction and no button; with no sentence under the lead, its row says when to press Check again. */
  expect(row(host, "copilot").querySelector("button:not([data-settings-dot])")).toBeNull();
  expect(said(row(host, "copilot").querySelector("[data-onboarding-copilot-manual]"))).toBe("Install the GitHub Copilot CLI yourself. Then press Check again beside this step's heading.");
});

test("a press starts one install by the program's name alone, and the row follows it through its steps to the lookup", async () => {
  const host = await mount();
  await press(starts(host)[0]);
  expect(posts().map((call) => call.body)).toEqual([{ program: "claude" }]);
  const claude = () => row(host, "claude");
  expect(claude().getAttribute("data-engine-state")).toBe("installing");
  expect(words(host, "claude")).toBe("Downloading the installer · 0 s");
  expect(claude().querySelector("[data-settings-dot]")?.getAttribute("data-settings-dot")).toBe("warn");
  expect(claude().querySelector("[data-settings-dot]")?.getAttribute("aria-label")).toBe("Claude Code: Stops by itself after five minutes.");
  expect(Array.from(claude().querySelectorAll("[data-install-step]")).map((step) => `${said(step)}=${step.getAttribute("data-install-step-state")}`)).toEqual(["1Download the installer=current", "2Install=todo", "3Check the version=todo"]);
  expect(said(claude().querySelector("[data-onboarding-install-cancel]"))).toBe("Cancel");
  /* While an install runs no row holds the filled button, and the other rows keep theirs to press. */
  expect(filled(host)).toEqual([]);
  expect(starts(host).map((button) => button.getAttribute("data-onboarding-install-start"))).toEqual(["codex", "antigravity"]);
  expect(starts(host).every((button) => !button.disabled)).toBeTrue();

  polls["operation-claude"] = [job("claude", { step: "install", elapsedMs: 12_400, details: { source: "https://claude.ai/install.sh", folder: "~/.local/bin", sha256: "ab".repeat(32), log: ["Downloading Claude Code 2.1.334", "Installing into ~/.local/bin"] } })];
  await afterPoll();
  expect(words(host, "claude")).toBe("Installing · 12 s");
  expect(Array.from(claude().querySelectorAll("[data-install-step]")).map((step) => step.getAttribute("data-install-step-state"))).toEqual(["done", "current", "todo"]);
  expect(claude().querySelector("[aria-current=step]")?.getAttribute("data-install-step")).toBe("install");
  /* Details unfolds the address, the folder and the installer's own last lines. */
  expect(claude().querySelector("[data-onboarding-install-details]")).toBeNull();
  const toggle = claude().querySelector<HTMLButtonElement>("[data-onboarding-install-details-toggle]")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await press(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const details = claude().querySelector("[data-onboarding-install-details]")!;
  expect(toggle.getAttribute("aria-controls")).toBe(details.id);
  expect(Array.from(details.querySelectorAll("dt, dd")).map(said)).toEqual(["From", "https://claude.ai/install.sh", "Into", "~/.local/bin"]);
  /* From and Into break only after a slash: a file name is one piece. */
  expect(Array.from(details.querySelectorAll("dd")).map((value) => Array.from(value.querySelectorAll("[data-path-piece]")).map((piece) => piece.textContent))).toEqual([["https://", "claude.ai/", "install.sh"], ["~/", ".local/", "bin"]]);
  expect(said(details.querySelector("pre"))).toBe("Downloading Claude Code 2.1.334\nInstalling into ~/.local/bin");

  /* It ends well: the same reads "Check again" makes follow once, and until they answer the row stays on its last step with nothing to cancel. */
  let release!: () => void;
  holdLookup = new Promise<void>((resolve) => { release = resolve; });
  polls["operation-claude"] = [job("claude", { state: "succeeded", step: "check", elapsedMs: 14_900 })];
  await afterPoll();
  expect(lookups).toBe(1);
  expect(words(host, "claude")).toBe("Checking the version · 14 s");
  expect(Array.from(claude().querySelectorAll("[data-install-step]")).map((step) => step.getAttribute("data-install-step-state"))).toEqual(["done", "done", "current"]);
  expect(claude().querySelector("[data-onboarding-install-cancel]")).toBeNull();
  cli = { ...cli, claude: "found" };
  await act(async () => { release(); await settle(); });
  await afterPoll();
  expect(lookups).toBe(1);
  expect(claude().getAttribute("data-engine-state")).toBe("signed-out");
  expect(words(host, "claude")).toBe("Installed, signed out");
  /* The finished job is polled no further. */
  const asked = dom.calls.filter((call) => call.url.includes("/api/accounts/install/")).length;
  await afterPoll();
  expect(dom.calls.filter((call) => call.url.includes("/api/accounts/install/")).length).toBe(asked);
});

test("Cancel stops the job by its operation id and the row is as it was", async () => {
  const host = await mount();
  await press(starts(host)[1]);
  expect(row(host, "codex").getAttribute("data-engine-state")).toBe("installing");
  await press(row(host, "codex").querySelector("[data-onboarding-install-cancel]"));
  expect(dom.calls.filter((call) => call.method === "DELETE").map((call) => new URL(call.url, "http://127.0.0.1:8898").pathname)).toEqual(["/api/accounts/install/operation-codex"]);
  expect(row(host, "codex").getAttribute("data-engine-state")).toBe("missing");
  expect(words(host, "codex")).toBe("Not installed");
  expect(starts(host).map((button) => button.getAttribute("data-onboarding-install-start"))).toEqual(["claude", "codex", "antigravity"]);
  expect(filled(host)).toEqual(["Install"]);
});

test.each([
  [{ code: "download_failed", exitCode: null, started: false }, "No connection to the vendor's site. Check the network, or run the command yourself.", "The vendor's site did not answer."],
  [{ code: "installer_failed", exitCode: 3, started: true }, "The installer stopped with exit code 3. What it left is in Details.", "The installer exited with code 3."],
  [{ code: "installer_failed", exitCode: null, started: true }, "The installer stopped before it finished. What it left is in Details.", "The installer stopped early."],
  [{ code: "installer_failed", exitCode: null, started: false }, "The installer could not start. Nothing was changed.", "The installer could not start."],
  [{ code: "timeout", exitCode: null, started: true }, "The install took longer than five minutes and was stopped.", "Stopped after five minutes."],
  [{ code: "no_space", exitCode: null, started: false }, "Less than 1 GB is free in your home folder.", "Under 1 GB of free space."],
  [{ code: "not_found_after_install", exitCode: 0, started: true }, "The installer finished and the program is not where it should be. The folder is in Details.", "The program was not found afterwards."],
] as Array<[InstallFailure, string, string]>)("a failed install (%o) says why in the row, holds Try again and offers the command to run by hand", async (failure, sentence, cause) => {
  const host = await mount();
  await press(starts(host)[0]);
  polls["operation-claude"] = [{ ...failed("claude", failure), details: { source: "https://claude.ai/install.sh", folder: "~/.local/bin", sha256: null, log: ["curl: (6) Could not resolve host"] } }];
  await afterPoll();
  const claude = row(host, "claude");
  expect(claude.getAttribute("data-engine-state")).toBe("install-failed");
  expect(words(host, "claude")).toBe("Install failed");
  /* The words take the dot's tone: amber, with the cause behind the dot. */
  expect(claude.querySelector("[data-onboarding-engine-header]")?.className).toContain("text-warning");
  expect(claude.querySelector("[data-settings-dot]")?.getAttribute("data-settings-dot")).toBe("warn");
  expect(claude.querySelector("[data-settings-dot]")?.getAttribute("aria-label")?.replaceAll("\u00a0", " ")).toBe(`Claude Code: ${cause}`);
  expect(claude.querySelector("[data-onboarding-install-failure]")?.getAttribute("data-onboarding-install-failure")).toBe(failure.code);
  expect(said(claude.querySelector("[data-onboarding-install-reason]"))).toBe(sentence);
  const retry = claude.querySelector<HTMLButtonElement>("[data-onboarding-install-start]")!;
  expect(said(retry)).toBe("Try again");
  /* The failed row is again the first that needs an action. */
  expect(filled(host)).toEqual(["Try again"]);
  const manual = claude.querySelector("[data-onboarding-install=claude]")!;
  expect(said(manual.querySelector("p"))).toBe("Or run this command yourself");
  expect(said(manual.querySelector("[data-onboarding-install-command]"))).toBe("curl -fsSL https://claude.ai/install.sh | bash");
  /* Details stands on the command's line, after the command and its copy control. */
  const toggle = manual.querySelector("[data-onboarding-install-details-toggle]")!;
  const line = manual.querySelector<HTMLElement>("[data-onboarding-install-line]")!;
  expect(toggle.parentElement).toBe(line);
  expect(line.contains(manual.querySelector("[data-onboarding-install-command]"))).toBeTrue();
  expect(manual.querySelector("[data-onboarding-install-command]")!.compareDocumentPosition(toggle) & 4).toBe(4);
  await press(toggle);
  expect(said(claude.querySelector("[data-onboarding-install-details] pre"))).toBe("curl: (6) Could not resolve host");
  /* A command is on the page now, so the step says once where to paste it and what to press. */
  expect(said(host.querySelector("[data-onboarding-recheck-hint]"))).toBe("Paste a program's command into Terminal on this computer, then press Check again.");
  expect(said(row(host, "copilot").querySelector("[data-onboarding-copilot-manual]"))).toBe("Install the GitHub Copilot CLI yourself.");
  /* Try again is a new install of the same program. */
  await press(retry);
  expect(posts().map((call) => call.body)).toEqual([{ program: "claude" }, { program: "claude" }]);
  expect(row(host, "claude").getAttribute("data-engine-state")).toBe("installing");
});

test("a system with no build fails with its sentence and offers no command that could not work either", async () => {
  const host = await mount();
  await press(starts(host)[2]);
  polls["operation-antigravity"] = [failed("antigravity", { code: "unsupported_platform", exitCode: null, started: false })];
  await afterPoll();
  const row3 = row(host, "antigravity");
  expect(said(row3.querySelector("[data-onboarding-install-reason]"))).toBe("This program has no build for this system.");
  expect(row3.querySelector("[data-settings-dot]")?.getAttribute("aria-label")).toBe("Antigravity: No build for this system.");
  expect(row3.querySelector("[data-onboarding-install-command]")).toBeNull();
  expect(host.querySelector("[data-onboarding-recheck-hint]")).toBeNull();
});

test("an install that was already running when the page opened joins the row, and one that ended earlier does not", async () => {
  jobs = { codex: job("codex", { step: "install", elapsedMs: 31_000 }), antigravity: failed("antigravity", { code: "timeout", exitCode: null, started: true }) };
  const host = await mount();
  expect(words(host, "codex")).toBe("Installing · 31 s");
  expect(row(host, "antigravity").getAttribute("data-engine-state")).toBe("missing");
  expect(filled(host)).toEqual([]);
  expect(posts()).toEqual([]);
});

test.each([
  ["a team member", { mode: "command", reason: "member" }, "this computer"],
  ["a staging release", { mode: "command", reason: "staging" }, "this computer"],
  ["macOS, until its run is recorded", { mode: "command", reason: "platform" }, "this computer"],
  ["a Viewer in a container", { mode: "command", reason: "container" }, "the computer running Delegatus"],
] as Array<[string, InstallOffer, string]>)("%s is offered no button: each row shows its command and the step says where to paste it", async (_name, offered, machine) => {
  offer = offered;
  const host = await mount();
  expect(starts(host)).toEqual([]);
  expect(host.querySelector("[data-onboarding-install-source]")).toBeNull();
  expect(Array.from(host.querySelectorAll("[data-onboarding-install-command]")).map(said)).toEqual([
    "curl -fsSL https://claude.ai/install.sh | bash", "curl -fsSL https://chatgpt.com/codex/install.sh | sh -s -- --release 0.180.0", "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  ]);
  expect(said(host.querySelector("[data-onboarding-recheck-hint]"))).toBe(`Paste a program's command into Terminal on ${machine}, then press Check again.`);
  expect(said(host.querySelector("[data-onboarding-accounts-lead]"))).toBe("Agents run through the programs below, on your own subscriptions. One signed-in account is enough to start.");
  expect(filled(host)).toEqual([]);
});

test("a team member reads an install the owner started, with no Cancel and no Details, and a failed one with no Try again", async () => {
  offer = { mode: "command", reason: "member" };
  jobs = { claude: job("claude", { step: "install", elapsedMs: 5_000, details: null }) };
  const host = await mount();
  const claude = () => row(host, "claude");
  expect(words(host, "claude")).toBe("Installing · 5 s");
  expect(claude().querySelectorAll("[data-install-step]")).toHaveLength(3);
  expect(claude().querySelector("[data-onboarding-install-cancel]")).toBeNull();
  expect(claude().querySelector("[data-onboarding-install-details-toggle]")).toBeNull();
  polls["operation-claude"] = [{ ...failed("claude", { code: "timeout", exitCode: null, started: true }), details: null }];
  await afterPoll();
  expect(words(host, "claude")).toBe("Install failed");
  expect(said(claude().querySelector("[data-onboarding-install-reason]"))).toBe("The install took longer than five minutes and was stopped.");
  expect(claude().querySelector("button:not([data-settings-dot]):not([aria-label])")).toBeNull();
  expect(said(claude().querySelector("[data-onboarding-install-command]"))).toBe("curl -fsSL https://claude.ai/install.sh | bash");
});

test("a system the vendors have no build for reads its own state word in each row and says what to do once, in the lead: no button and no command", async () => {
  offer = { mode: "no_build", reason: "platform" };
  const host = await mount();
  expect(starts(host)).toEqual([]);
  expect(host.querySelector("[data-onboarding-install-command]")).toBeNull();
  expect(host.querySelector("[data-onboarding-install-no-build]")).toBeNull();
  expect(["claude", "codex", "antigravity"].map((program) => words(host, program))).toEqual(Array(3).fill("No build for this system"));
  expect(said(host.querySelector("[data-onboarding-accounts-lead]"))).toContain("None of these programs has a build for this system. Run Delegatus on Linux, macOS or Windows");
  expect(host.querySelector("[data-onboarding-recheck-hint]")).toBeNull();
  expect(filled(host)).toEqual([]);
});

test("a start the server refuses reads the offer again, and the rows show what the host really offers", async () => {
  const host = await mount();
  refuseStart = { status: 409, body: { code: "container", command: "curl -fsSL https://claude.ai/install.sh | bash" } };
  offer = { mode: "command", reason: "container" };
  await press(starts(host)[0]);
  expect(starts(host)).toEqual([]);
  expect(row(host, "claude").getAttribute("data-engine-state")).toBe("missing");
  expect(said(row(host, "claude").querySelector("[data-onboarding-install-command]"))).toBe("curl -fsSL https://claude.ai/install.sh | bash");
});

test("a job the Viewer no longer knows leaves the row to the next check", async () => {
  const host = await mount();
  await press(starts(host)[0]);
  polls["operation-claude"] = [404];
  jobs = {};
  await afterPoll();
  expect(lookups).toBe(1);
  expect(row(host, "claude").getAttribute("data-engine-state")).toBe("missing");
  expect(said(starts(host)[0])).toBe("Install");
});

test("on Windows the rows keep the PowerShell line whatever the server offers", async () => {
  offer = { mode: "command", reason: "platform" };
  const host = await mount("win32");
  expect(starts(host)).toEqual([]);
  expect(said(row(host, "claude").querySelector("[data-onboarding-install-command]"))).toBe("irm https://claude.ai/install.ps1 | iex");
  expect(words(host, "codex")).toBe("Needs WSL 2 on Windows");
});

test("the welcome says Delegatus can install a program only where it can", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  const draw = (canInstall: boolean) => act(async () => { root.render(<WelcomeStep claude={engineState("claude")} codex={engineState("codex")} antigravity={agy} cli={NOTHING} canInstall={canInstall} now={NOW} onContinue={() => {}} onAccounts={() => {}} />); await settle(); });
  await draw(true);
  expect(said(host.querySelector("[data-onboarding-welcome-question]"))).toBe("No agent program is installed yet. Delegatus can install one for you, into your home folder and without administrator rights.");
  expect(said(host.querySelector("[data-onboarding-welcome-accounts]"))).toBe("Choose what to install");
  await draw(false);
  expect(said(host.querySelector("[data-onboarding-welcome-question]"))).toBe("No agent program is installed yet. The next step shows the command that installs each one.");
});
