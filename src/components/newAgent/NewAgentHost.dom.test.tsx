import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, useEffect, useState } from "react";
import type { Root } from "react-dom/client";

import { setRuntimeUiEnabledForTests } from "@/hooks/runtimeBus";
import type { StartContext } from "@/lib/agent/startContext";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle, typeInto } from "@/test-helpers/onboardingDom";

/*
 * The New agent window: who answers, a question, what the agent receives, and
 * the conversation it goes on as. The launch itself is the board draft's own,
 * so these cases hold the window's part: what it asks for, what it says
 * before and after, what stays after a close, and what a failure leaves.
 */

const dom = installOnboardingDom();
installActEnv();
setRuntimeUiEnabledForTests(false);
class QuietObserver { observe() {} unobserve() {} disconnect() {} }
class QuietSource { static CLOSED = 2; readyState = 1; close() {} addEventListener() {} removeEventListener() {} }
Object.assign(globalThis, { ResizeObserver: QuietObserver, IntersectionObserver: QuietObserver, EventSource: QuietSource, Element: dom.dom.Element, HTMLTextAreaElement: dom.dom.HTMLTextAreaElement, getComputedStyle: dom.dom.getComputedStyle.bind(dom.dom), requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
const { createRoot } = await import("react-dom/client");
const { NewAgentHost } = await import("./NewAgentHost");
const { readFleet } = await import("../navigation/fleet");
const { TaskToastHost } = await import("../tasks/taskToast");
const { setTeamViewForTests } = await import("../team/teamClient");
const { createMobileNav, MobileNavContext, topScreen } = await import("../mobile/mobileNav");
const { fakeHistory } = await import("../mobile/mobileNavTestHistory");

const NOW = 1_800_000_000;
const file = (project: string, cwd: string, more: Partial<FileEntry> = {}) => ({
  root: "claude-projects", engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: NOW - 100, size: 1, proc: null, pid: null, model: null,
  waitingInput: null, activity: "idle", pendingQuestion: null, project, projectName: project[0]!.toUpperCase() + project.slice(1), cwd, projectRoot: cwd, path: `/sessions/${project}.jsonl`, name: `${project}.jsonl`, title: project, ...more,
}) as unknown as FileEntry;
const projects = [file("atlas", "/srv/work/atlas"), file("birch", "/srv/work/birch")];
const capability = { supported: true, reason: null, formats: ["image/png"], maxImages: 4, maxRawBytesPerImage: 1_000_000, maxEncodedBytesPerRequest: 4_000_000 };
const learned = Array.from({ length: 5 }, (_, index) => ({ id: `r_${index}`, text: `Learned rule ${index + 1}` }));

let home: { project: string; displayName: string } | null;
let answer: () => Response | Promise<Response>;
let rules: (body: Record<string, unknown>) => Response | Promise<Response>;
let setPage!: (next: { open?: boolean; files?: FileEntry[] }) => void;
let nav: ReturnType<typeof createMobileNav>;
let mounted: { root: Root; host: HTMLDivElement } | null = null;
beforeEach(() => {
  sessionStorage.clear();
  home = { project: "home-user", displayName: "home-user" };
  answer = () => jsonResponse({ error: "no answer set" }, 400);
  rules = () => jsonResponse({ rules: learned, ceiling: learned.length });
  dom.setRoute((url, init) => {
    if (url === "/api/spawn/context") return rules(JSON.parse(String(init?.body)) as Record<string, unknown>);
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
  setTeamViewForTests(null);
  setLocale("en");
});

const rest = async () => { await act(async () => { await settle(12); }); };
function Page({ phone }: { phone: boolean }) {
  const [page, set] = useState({ open: false, files: projects, request: 0 });
  useEffect(() => { setPage = (next) => set((current) => ({ ...current, ...next, request: current.request + (next.open ? 1 : 0) })); }, []);
  const { files } = page;
  return (
    <MobileNavContext value={nav}>
      <button type="button" data-opener="" onClick={() => setPage({ open: true })}>New agent</button>
      <NewAgentHost
        request={page.request} open={page.open} phone={phone} onClose={() => setPage({ open: false })} files={files} now={NOW}
        projectCatalog={[]} pipelines={[]} workflows={[]} fleet={readFleet(files, NOW, [])} archivedProjects={new Set(["birch"])} crownedProjects={new Set()}
      />
      <TaskToastHost floating />
    </MobileNavContext>
  );
}
async function mount({ phone = false, open = true } = {}) {
  nav = createMobileNav(fakeHistory().host);
  if (phone) nav.push({ kind: "new-agent" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<Page phone={phone} />));
  if (open) {
    const opener = host.querySelector<HTMLButtonElement>("[data-opener]")!;
    opener.focus();
    await click(opener);
  }
}
const show = async (open = true) => { await act(async () => setPage({ open })); await rest(); };
const showFiles = async (files: FileEntry[]) => { await act(async () => setPage({ files })); await rest(); };
const panel = () => document.querySelector("[data-nav-window='new-agent'], [data-new-agent-screen]");
const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const question = () => panel()!.querySelector<HTMLTextAreaElement>("[data-start-question]")!;
const start = () => panel()!.querySelector<HTMLButtonElement>("[data-start-agent]")!;
const picked = (of: string) => panel()!.querySelector(`[data-pick='${of}']`)!.textContent;
const figure = (name: "usual" | "clean") => find(`[data-start-figure='${name}']`);
const chosen = () => find("[data-start-figure][aria-checked='true']")!.dataset.startFigure;
const costume = (role: string) => find(`[data-role-choice='${role}']`);
const parts = () => [...document.querySelectorAll<HTMLElement>("[data-parts] [data-part]")].map((part) => part.dataset.part);
const line = () => find("[data-start-gets] [data-start-contents]")!.textContent;
const click = async (element: Element | null) => {
  expect(element).toBeTruthy();
  await act(async () => { (element as HTMLElement).click(); });
  await rest();
};
const press = async (element: Element, key: string) => {
  await act(async () => { element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  await rest();
};
const write = async (value: string) => {
  const props = (question() as unknown as Record<string, { onChange(event: unknown): void }>)[Object.keys(question()).find((name) => name.startsWith("__reactProps$"))!]!;
  await act(async () => props.onChange({ target: { value } }));
  await rest();
};
const pick = async (of: string, id: string) => {
  await click(panel()!.querySelector(`[data-pick='${of}']`));
  await click(find(`[data-drop-choice='${id}'], [data-start-choice='${id}']`));
};
const addRule = async (rule: string) => {
  await click(find("[data-add-rule]"));
  await act(async () => typeInto(find<HTMLInputElement>("[data-rule-field]")!, rule));
  await press(find("[data-rule-field]")!, "Enter");
};
const posts = (url = "/api/spawn") => dom.calls.filter((call) => call.method === "POST" && call.url === url).map((call) => call.body as Record<string, unknown>);
const sentContext = () => posts().at(-1)!.startContext as StartContext;
const t = (key: string, params?: Record<string, unknown>) => translate("en", key as MessageKey, params as never);
const receipt = () => jsonResponse({ ok: true, path: null, transport: "structured", launchId: "launch-sample", conversationId: "conversation_sample", state: "launching", prompt: "queued" });
const launchedFile = (more: Partial<FileEntry> = {}) => file("home-user", "/home/user", { path: "spawn:launch-sample", conversationId: "conversation_sample", ...more } as Partial<FileEntry>);

test("nothing is read until the first press, and the window is on screen before it reads the rules", async () => {
  await mount({ open: false });
  expect(dom.calls).toEqual([]);
  let onScreen = false;
  rules = () => { onScreen = Boolean(question()); return jsonResponse({ rules: learned, ceiling: 5 }); };
  await click(find("[data-opener]"));
  expect(posts("/api/spawn/context")).toHaveLength(1);
  expect(onScreen).toBe(true);
});

test("it opens on the question, on the usual agent in the home folder, and goes on as the conversation", async () => {
  await mount();
  expect(document.activeElement === question()).toBe(true);
  expect(chosen()).toBe("usual");
  expect(document.querySelectorAll("[data-role-choice]")).toHaveLength(0);
  expect(picked("project")).toBe(t("nav.start.home"));
  expect(start().disabled).toBe(true);
  await write("What changed in the last release?");
  answer = receipt;
  await click(start());
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).toMatchObject({ cwd: "~", prompt: "What changed in the last release?", engine: "claude", startContext: { clean: false, repository: false, role: null, rules: [] } });
  expect(panel()!.hasAttribute("data-started")).toBe(true);
  expect(panel()!.getAttribute("aria-label")).toBe("What changed in the last release?");
  expect(find("[data-start-facts]")!.textContent).toBe(`${t("nav.start.usual")} · ${t("nav.start.home")}`);

  /* The next press asks a new question; the conversation is left to its board. */
  await show(false);
  await show();
  expect([question().value, panel()!.hasAttribute("data-started")]).toEqual(["", false]);
});

test("a clean agent wears one costume at a time, and a second press takes it off", async () => {
  await mount();
  await click(figure("clean"));
  expect([...document.querySelectorAll<HTMLElement>("[data-role-choice]")].map((choice) => choice.dataset.roleChoice)).toEqual(["builder", "architect", "cleaner", "prod-auditor", "deployer", "merger", "visual-critic"]);
  expect(line()).toBe(t("nav.start.toolsOnly"));
  await click(costume("architect"));
  await click(costume("builder"));
  expect([...document.querySelectorAll("[data-role-choice][aria-pressed='true']")].map((choice) => choice.getAttribute("data-role-choice"))).toEqual(["builder"]);
  await click(costume("builder"));
  expect(document.querySelectorAll("[data-role-choice][aria-pressed='true']")).toHaveLength(0);
  await click(costume("builder"));
  await write("Look at the build");
  answer = receipt;
  await click(start());
  expect(sentContext()).toEqual({ clean: true, repository: false, role: "builder", rules: [] });
});

test("the arrows move the choice of who answers, as in a radio group", async () => {
  await mount();
  figure("usual")!.focus();
  await press(figure("usual")!, "ArrowRight");
  expect(chosen()).toBe("clean");
  expect(document.activeElement === figure("clean")).toBe(true);
  expect([figure("usual")!.tabIndex, figure("clean")!.tabIndex]).toEqual([-1, 0]);
});

test("the repository's instructions are off in a clean start, with a switch that only a picked project has", async () => {
  await mount();
  await click(figure("clean"));
  expect(find("[data-repository-switch]")).toBeNull();
  await click(find("[data-start-contents]"));
  expect(parts()).toEqual(["memory"]);
  await pick("project", "atlas");
  const toggle = () => find("[data-repository-switch]")!;
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(find("[data-part='repository']")!.textContent).toContain("CLAUDE.md");
  await pick("agent", [...await agentsOffered()].find((id) => id.startsWith("codex/"))!);
  expect(find("[data-part='repository']")!.textContent).toContain("AGENTS.md");
  await click(toggle());
  await write("Look at the build");
  answer = receipt;
  await click(start());
  expect(posts()[0]).toMatchObject({ cwd: "/srv/work/atlas", engine: "codex", startContext: { clean: true, repository: true, role: null, rules: [] } });
});
const agentsOffered = async () => {
  await click(panel()!.querySelector("[data-pick='agent']"));
  const ids = [...document.querySelectorAll<HTMLElement>("[data-drop-choice]")].map((choice) => choice.dataset.dropChoice!);
  await click(panel()!.querySelector("[data-pick='agent']"));
  return ids;
};

test("a switch turned on for a project is not sent from the home folder", async () => {
  await mount();
  await click(figure("clean"));
  await pick("project", "atlas");
  await click(find("[data-repository-switch]"));
  await pick("project", "home");
  await write("Look at the build");
  answer = receipt;
  await click(start());
  expect(sentContext().repository).toBe(false);
});

test("a clean start is offered on Claude and Codex alone, and another engine gives way to them", async () => {
  await mount();
  const engines = async () => [...new Set((await agentsOffered()).map((id) => id.split("/")[0]))];
  expect(await engines()).toEqual(["claude", "codex", "copilot", "antigravity"]);
  await pick("agent", (await agentsOffered()).find((id) => id.startsWith("copilot/"))!);
  await click(figure("clean"));
  expect(await engines()).toEqual(["claude", "codex"]);
  expect(picked("agent")).toContain("Claude");
});

test("the line opens into what goes in, says how many rules at most, and shows them", async () => {
  await mount();
  expect(line()).toBe("Delegatus tools, memory and rules");
  await click(find("[data-start-contents]"));
  expect(parts()).toEqual(["memory"]);
  expect(find("[data-read-rules]")!.textContent).toBe("up to 5 rules");
  await click(find("[data-read-rules]"));
  const shown = () => [...document.querySelectorAll("[data-start-rules] li")].map((rule) => rule.textContent);
  expect(shown()).toEqual(["Learned rule 1", "Learned rule 2", "Learned rule 3"]);
  await click(find("[data-more-rules]"));
  expect(shown()).toHaveLength(5);
  /* Folded, the focus stays on the line. */
  await click(find("[data-start-contents]"));
  expect(find("[data-parts]")).toBeNull();
  expect(document.activeElement === find("[data-start-contents]")).toBe(true);
});

test("a costume reads the rules of its own role; a bare clean agent reads none", async () => {
  await mount();
  dom.calls.length = 0;
  await click(figure("clean"));
  expect(posts("/api/spawn/context")).toEqual([]);
  await click(costume("merger"));
  expect(posts("/api/spawn/context")).toEqual([{ engine: "claude", cwd: "~", startContext: { clean: true, role: "merger" } }]);
});

test("rules that could not be read can be asked for again, and the start does not wait for them", async () => {
  rules = () => jsonResponse({ error: "busy" }, 503);
  await mount();
  await click(find("[data-start-contents]"));
  await write("Look at the build");
  expect(start().disabled).toBe(false);
  rules = () => jsonResponse({ rules: learned.slice(0, 1), ceiling: 1 });
  await click(find("[data-rules-retry]"));
  expect(find("[data-read-rules]")!.textContent).toBe("up to 1 rule");
});

test("a rule of the person's own is added with Enter, dropped with Escape, and can be removed", async () => {
  await mount();
  await click(find("[data-start-contents]"));
  await addRule("Answer in one paragraph.");
  await addRule("Name the files you read.");
  expect(document.activeElement === find("[data-add-rule]")).toBe(true);
  await click(find("[data-add-rule]"));
  await act(async () => typeInto(find<HTMLInputElement>("[data-rule-field]")!, "never mind"));
  await press(find("[data-rule-field]")!, "Escape");
  expect(panel()).toBeTruthy();
  expect(parts()).toEqual(["memory", "rule", "rule"]);
  await click(document.querySelectorAll("[data-remove-rule]")[0]!);
  expect(find("[data-part='rule']")!.textContent).toBe("Name the files you read.");
  expect(document.activeElement === find("[data-add-rule]")).toBe(true);
  /* A rule still in its field when Start is pressed goes in as well. */
  await write("Look at the build");
  await click(find("[data-add-rule]"));
  await act(async () => typeInto(find<HTMLInputElement>("[data-rule-field]")!, "Leave the tests alone."));
  answer = receipt;
  await click(start());
  expect(sentContext().rules).toEqual(["Name the files you read.", "Leave the tests alone."]);
});

test("after the start the list says exactly how many rules went in", async () => {
  await mount();
  await click(figure("clean"));
  await click(costume("builder"));
  await write("Look at the build");
  answer = receipt;
  let asked = 0;
  rules = (body) => {
    if (body.launchId !== "launch-sample") return jsonResponse({ rules: learned, ceiling: 5 });
    asked += 1;
    return asked === 1 ? jsonResponse({ state: "pending" }, 202) : jsonResponse({ rules: [learned[0], { id: "r_9", text: null }], count: 2 });
  };
  await click(start());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  await click(find("[data-start-received]"));
  expect(find("[data-read-rules]")!.textContent).toBe(t("roleMemory.total", { count: 2 }));
  /* Only what went in is listed: the memory left out is absent, and nothing can be changed. */
  expect(parts()).toEqual(["tools", "role"]);
  expect([find("[data-add-rule]"), find("[data-repository-switch]")]).toEqual([null, null]);
  await click(find("[data-read-rules]"));
  expect([...document.querySelectorAll("[data-start-rules] li")].map((rule) => rule.textContent)).toEqual(["Learned rule 1", t("nav.start.ruleGone")]);
});

test("a member is offered the clean agent without the costumes, and reads no rules", async () => {
  setTeamViewForTests({ mode: "team", me: { id: "m_1", name: "Member", role: "member" } } as unknown as Parameters<typeof setTeamViewForTests>[0]);
  await mount();
  await click(figure("clean"));
  expect(document.querySelectorAll("[data-role-choice]")).toHaveLength(0);
  expect(posts("/api/spawn/context")).toEqual([]);
});

test("a picked project gives its folder, a picked agent its engine and model; the archive is not offered", async () => {
  await mount();
  await click(panel()!.querySelector("[data-pick='project']"));
  expect([...document.querySelectorAll("[data-drop-choice]")].map((choice) => choice.getAttribute("data-drop-choice"))).toEqual(["home", "atlas"]);
  await click(find("[data-drop-choice='atlas']"));
  expect(picked("project")).toContain("Atlas");
  const codex = (await agentsOffered()).find((id) => id.startsWith("codex/"))!;
  await pick("agent", codex);
  await write("Look at the build");
  answer = receipt;
  await click(start());
  expect(posts()[0]).toMatchObject({ cwd: "/srv/work/atlas", engine: "codex", model: codex.slice("codex/".length) });
  expect(find("[data-start-facts]")!.textContent).toContain("Atlas");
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

test("the choice of agent stays with a kept question, and an emptied one opens on the usual agent", async () => {
  await mount();
  await click(figure("clean"));
  await click(costume("deployer"));
  await write("Half a question");
  await show(false);
  await show();
  expect([chosen(), costume("deployer")!.getAttribute("aria-pressed")]).toEqual(["clean", "true"]);
  await write("");
  await show(false);
  await show();
  expect(chosen()).toBe("usual");
});

test("Escape closes the window and gives the focus back to what opened it, before the start and after it", async () => {
  await mount();
  await press(question(), "Escape");
  expect(panel()).toBeNull();
  expect(document.activeElement === find("[data-opener]")).toBe(true);
  await click(find("[data-opener]"));
  await write("Look at the build");
  answer = receipt;
  await click(start());
  await click(find("[data-start-close]"));
  expect(panel()).toBeNull();
  expect(document.activeElement === find("[data-opener]")).toBe(true);
});

test("a refused start keeps the window, the words and the reason", async () => {
  await mount();
  await write("Look at the build");
  answer = () => jsonResponse({ error: "the account is out of its limit" }, 400);
  await click(start());
  expect(question().value).toBe("Look at the build");
  expect(panel()!.querySelector("[role='alert']")!.textContent).toContain("out of its limit");
  expect(panel()!.hasAttribute("data-started")).toBe(false);
});

test("a launch that fails after its receipt brings the question back with the reason and every choice", async () => {
  await mount();
  await click(figure("clean"));
  await click(costume("cleaner"));
  await write("Look at the build");
  answer = receipt;
  await click(start());
  expect(panel()!.hasAttribute("data-started")).toBe(true);
  await showFiles([...projects, launchedFile({ spawn: { launchId: "launch-sample", state: "failed", error: "the CLI is not signed in" } } as unknown as Partial<FileEntry>)]);
  expect(question().value).toBe("Look at the build");
  expect(find("[data-start-error]")!.textContent).toBe("the CLI is not signed in");
  expect([chosen(), costume("cleaner")!.getAttribute("aria-pressed")]).toEqual(["clean", "true"]);
  /* The next start is a new launch. */
  await click(start());
  expect(posts()).toHaveLength(2);
  expect(posts()[1]!.clientAttemptId).not.toBe(posts()[0]!.clientAttemptId);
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
  expect(panel()).toBeNull();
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

test("on the phone it is a screen whose lists are sheets of the phone's own history", async () => {
  await mount({ phone: true });
  expect(find("[data-new-agent-screen]")).toBeTruthy();
  expect(find("[data-nav-window]")).toBeNull();
  /* The keyboard waits for a tap on the field. */
  expect(document.activeElement === question()).toBe(false);
  await click(figure("clean"));
  await pick("project", "atlas");
  expect(picked("project")).toContain("Atlas");
  expect(nav.getState().sheet).toBeNull();
  await click(find("[data-start-contents]"));
  expect(nav.getState().sheet).toBe("card");
  await addRule("Answer in one paragraph.");
  await act(async () => nav.closeSheet());
  await rest();
  expect(line()).toContain("your rule");
  await write("Look at the build");
  answer = receipt;
  await click(start());
  expect(sentContext().rules).toEqual(["Answer in one paragraph."]);
  expect(topScreen(nav.getState()).kind).toBe("new-agent");
  expect(find("[data-new-agent-screen]")!.getAttribute("aria-label")).toBe("Look at the build");
  await click(find("[data-start-received]"));
  expect(find("[data-start-received-list]")!.textContent).toContain("Answer in one paragraph.");
});

test("a draft asked again keeps persistent mode together with the effort it replaced", async () => {
  const { reopenDraft } = await import("../DraftAgentPane");
  const key = (id: string, name: string) => `llvDraftPane:${id}:${name}`;
  sessionStorage.setItem(key("first", "effort"), "persistent");
  sessionStorage.setItem(key("first", "effortBeforePersistent"), "xhigh");
  reopenDraft("first", "second", "Again");
  expect(["effort", "effortBeforePersistent"].map((name) => sessionStorage.getItem(key("second", name)))).toEqual(["persistent", "xhigh"]);
  expect(sessionStorage.getItem(key("first", "effortBeforePersistent"))).toBeNull();
});
