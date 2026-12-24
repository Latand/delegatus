import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useEffect, useState } from "react";
import type { Root } from "react-dom/client";

import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle } from "@/test-helpers/onboardingDom";

/*
 * The sidebar's New agent window: a question, the project, the agent. What it
 * sends is the board draft's own launch, so these cases hold the window's
 * part: where the agent starts, what stays after a close, and what a refusal
 * leaves behind.
 */

const dom = installOnboardingDom();
installActEnv();
setRuntimeUiEnabledForTests(false);
const { createRoot } = await import("react-dom/client");
const { NewAgentHost } = await import("./NewAgentWindow");
const { readFleet } = await import("./fleet");
const { TaskToastHost } = await import("../tasks/taskToast");

const NOW = 1_800_000_000;
const file = (project: string, cwd: string) => ({
  root: "claude-projects", engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: NOW - 100, size: 1, proc: null, pid: null, model: null,
  waitingInput: null, activity: "idle", pendingQuestion: null, project, projectName: project[0]!.toUpperCase() + project.slice(1), cwd, projectRoot: cwd, path: `/sessions/${project}.jsonl`, name: `${project}.jsonl`, title: project,
}) as unknown as FileEntry;
const files = [file("atlas", "/srv/work/atlas"), file("birch", "/srv/work/birch")];
const capability = { supported: true, reason: null, formats: ["image/png"], maxImages: 4, maxRawBytesPerImage: 1_000_000, maxEncodedBytesPerRequest: 4_000_000 };

let home: { project: string; displayName: string } | null;
let answer: () => Response | Promise<Response>;
const launched: FileEntry[] = [];
let openWindow!: (open: boolean) => void;
let mounted: { root: Root; host: HTMLDivElement } | null = null;
beforeEach(() => {
  sessionStorage.clear();
  home = { project: "home-user", displayName: "home-user" };
  answer = () => jsonResponse({ error: "no answer set" }, 400);
  launched.length = 0;
  dom.setRoute((url, init) => {
    if (!url.startsWith("/api/spawn")) return undefined;
    if (init?.method === "POST") return answer();
    return jsonResponse({ dirs: [], cwd: null, cwdExists: false, home, spawnTransport: "structured", imageInput: { claude: capability, codex: capability } });
  });
});
afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted.host.remove();
    mounted = null;
  }
  setLocale("en");
});

const rest = async () => { await act(async () => { await settle(12); }); };
function Page() {
  const [open, setOpen] = useState(false);
  useEffect(() => { openWindow = setOpen; }, []);
  return (
    <>
      <NewAgentHost
        open={open} onClose={() => setOpen(false)} onLaunched={(entry) => launched.push(entry)} files={files} now={NOW}
        projectCatalog={[]} pipelines={[]} workflows={[]} fleet={readFleet(files, NOW, [])} archivedProjects={new Set(["birch"])} crownedProjects={new Set()}
      />
      <TaskToastHost floating />
    </>
  );
}
async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<Page />));
  await show();
}
const show = async (open = true) => { await act(async () => openWindow(open)); await rest(); };
const panel = () => document.querySelector("[data-nav-window='new-agent']");
const question = () => panel()!.querySelector<HTMLTextAreaElement>("[data-start-question]")!;
const start = () => panel()!.querySelector<HTMLButtonElement>("[data-start-agent]")!;
const picked = (of: string) => panel()!.querySelector(`[data-pick='${of}']`)!.textContent;
const click = async (element: Element | null) => {
  expect(element).toBeTruthy();
  await act(async () => { (element as HTMLElement).click(); });
  await rest();
};
const write = async (value: string) => {
  const props = (question() as unknown as Record<string, { onChange(event: unknown): void }>)[Object.keys(question()).find((name) => name.startsWith("__reactProps$"))!]!;
  await act(async () => props.onChange({ target: { value } }));
  await rest();
};
const pick = async (of: string, id: string) => {
  await click(panel()!.querySelector(`[data-pick='${of}']`));
  await click(document.querySelector(`[data-drop-choice='${id}']`));
};
const posts = () => dom.calls.filter((call) => call.method === "POST" && call.url === "/api/spawn").map((call) => call.body as Record<string, unknown>);
const t = (key: string) => translate("en", key as MessageKey);
const receipt = () => jsonResponse({ ok: true, path: null, transport: "structured", launchId: "launch-sample", conversationId: "conversation_sample", state: "launching", prompt: "queued" });

test("it opens on the question, in the home folder, and starts there", async () => {
  await mount();
  expect(document.activeElement === question()).toBe(true);
  expect(picked("project")).toBe(t("nav.start.home"));
  expect(start().disabled).toBe(true);
  await write("What changed in the last release?");
  expect(start().disabled).toBe(false);
  answer = receipt;
  await click(start());
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).toMatchObject({ cwd: "~", prompt: "What changed in the last release?", engine: "claude" });
  expect(launched.map(({ project }) => project)).toEqual(["home-user"]);
  expect(panel()).toBeNull();
});

test("a picked project gives its folder, a picked agent its engine and model; the archive is not offered", async () => {
  await mount();
  await click(panel()!.querySelector("[data-pick='project']"));
  expect([...document.querySelectorAll("[data-drop-choice]")].map((choice) => choice.getAttribute("data-drop-choice"))).toEqual(["home", "atlas"]);
  await click(document.querySelector("[data-drop-choice='atlas']"));
  expect(picked("project")).toBe("Atlas");
  await click(panel()!.querySelector("[data-pick='agent']"));
  const codex = [...document.querySelectorAll("[data-drop-choice]")].map((choice) => choice.getAttribute("data-drop-choice")!).find((id) => id.startsWith("codex/"))!;
  await click(document.querySelector(`[data-drop-choice='${codex}']`));
  await write("Look at the build");
  answer = receipt;
  await click(start());
  expect(posts()[0]).toMatchObject({ cwd: "/srv/work/atlas", engine: "codex", model: codex.slice("codex/".length) });
});

test("a person who may not start in the home folder has to pick a project first", async () => {
  home = null;
  await mount();
  await write("Look at the build");
  expect(picked("project")).toBe(t("nav.start.choose"));
  expect(start().disabled).toBe(true);
  await pick("project", "atlas");
  expect(start().disabled).toBe(false);
});

test("closed without a start, the words and the project are there at the next press", async () => {
  await mount();
  await write("Half a question");
  await pick("project", "atlas");
  await show(false);
  expect(panel()).toBeNull();
  await show();
  expect([question().value, picked("project")]).toEqual(["Half a question", "Atlas"]);
});

test("a refused start keeps the window, the words and the reason", async () => {
  await mount();
  await write("Look at the build");
  answer = () => jsonResponse({ error: "the account is out of its limit" }, 400);
  await click(start());
  expect(question().value).toBe("Look at the build");
  expect(panel()!.querySelector("[role='alert']")!.textContent).toContain("out of its limit");
  expect(launched).toEqual([]);
});

test("a start that finishes behind a closed window opens nothing; a refusal there says so and keeps the words", async () => {
  await mount();
  await write("First question");
  let release!: (response: Response) => void;
  answer = () => new Promise((resolve) => { release = resolve; });
  await click(start());
  expect(start().textContent).toBe(t("nav.start.sending"));
  await show(false);
  /* A press meanwhile asks a new question. */
  await show();
  expect(question().value).toBe("");
  await show(false);
  await act(async () => release(jsonResponse({ error: "refused" }, 400)));
  await rest();
  expect(document.body.textContent).toContain(t("nav.start.refused"));
  await show();
  expect(question().value).toBe("First question");

  await click(start());
  await show(false);
  await act(async () => release(receipt()));
  await rest();
  expect(launched).toEqual([]);
  await show();
  expect(question().value).toBe("");
});

test("a pasted picture stands in the message field's own tray and can be cleared", async () => {
  await mount();
  const props = (question() as unknown as Record<string, { onPaste(event: unknown): void }>)[Object.keys(question()).find((name) => name.startsWith("__reactProps$"))!]!;
  expect(panel()!.querySelector("[data-testid='attachment-tray']")).toBeNull();
  await act(async () => props.onPaste({ clipboardData: { files: [new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" })] }, preventDefault() {} }));
  await rest();
  const tray = panel()!.querySelector("[data-testid='attachment-tray']");
  expect(tray).toBeTruthy();
  /* Its rules and its press size are named under the field (composer/field.css). */
  expect(tray!.closest(".fld")).toBeTruthy();
  expect(tray!.querySelectorAll("[data-testid='attachment-tile']")).toHaveLength(1);
  await click(tray!.querySelector("[data-clear-all]"));
  expect(panel()!.querySelector("[data-testid='attachment-tray']")).toBeNull();
  expect(panel()!.querySelector(".fld")).toBeNull();
});
