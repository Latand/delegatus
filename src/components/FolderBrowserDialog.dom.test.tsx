import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale } from "@/lib/i18n";

import { breadcrumbTrail, FolderBrowserDialog, type FolderBrowserAnswer } from "./FolderBrowserDialog";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const ROOTS = ["/srv/repos", "/home/user"];
const LEVELS: Record<string, FolderBrowserAnswer> = {
  "": { roots: ROOTS, directory: null, parent: null, entries: ROOTS.map((root) => ({ path: root, name: root, repository: false })), truncated: false },
  "/srv/repos": {
    roots: ROOTS,
    directory: "/srv/repos",
    parent: null,
    entries: [
      { path: "/srv/repos/atlas", name: "atlas", repository: true },
      { path: "/srv/repos/notes", name: "notes", repository: false },
    ],
    truncated: false,
  },
  "/srv/repos/notes": { roots: ROOTS, directory: "/srv/repos/notes", parent: "/srv/repos", entries: [], truncated: false },
};

const requested: string[] = [];
const fakeFetch = (async (input: string) => {
  const dir = new URL(input, "http://localhost").searchParams.get("dir") ?? "";
  requested.push(dir);
  const answer = LEVELS[dir] ?? { ...LEVELS[""] };
  return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  requested.length = 0;
  dom.document.body.replaceChildren();
  setLocale("en");
});

async function settle(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function render(initial: string, onChoose: (directory: string) => void = () => {}, onClose: () => void = () => {}) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  root = createRoot(host as unknown as Element);
  await act(async () => root!.render(<FolderBrowserDialog initial={initial} fetcher={fakeFetch} onChoose={onChoose} onClose={onClose} />));
  await settle();
}

const q = (selector: string) => dom.document.querySelector(selector) as unknown as HTMLElement | null;
const entries = () => [...dom.document.querySelectorAll("[data-folder-browser-entry]")].map((el) => el.getAttribute("data-folder-browser-entry"));
const fire = async (el: Element | null, type: "click" | "dblclick") => {
  await act(async () => { el?.dispatchEvent(new dom.MouseEvent(type, { bubbles: true }) as unknown as Event); });
  await settle();
};

test("the trail starts at the longest root that holds the folder", () => {
  expect(breadcrumbTrail("/mnt/d/projects/RF/app", ["/mnt/d", "/mnt/d/projects"])).toEqual([
    { label: "/mnt/d/projects", path: "/mnt/d/projects" },
    { label: "RF", path: "/mnt/d/projects/RF" },
    { label: "app", path: "/mnt/d/projects/RF/app" },
  ]);
  expect(breadcrumbTrail("/srv/repos", ["/srv/repos"])).toEqual([{ label: "/srv/repos", path: "/srv/repos" }]);
  expect(breadcrumbTrail("/elsewhere", ["/srv/repos"])).toEqual([{ label: "/elsewhere", path: "/elsewhere" }]);
});

test("with nothing chosen the window opens on the places, and opening one lists its folders with git marks", async () => {
  await render("");
  expect(requested).toEqual([""]);
  expect(entries()).toEqual(ROOTS);
  await fire(q('[data-folder-browser-entry="/srv/repos"]'), "dblclick");
  expect(entries()).toEqual(["/srv/repos/atlas", "/srv/repos/notes"]);
  expect(q('[data-folder-browser-entry="/srv/repos/atlas"]')?.textContent).toContain("git");
  expect(q('[data-folder-browser-entry="/srv/repos/notes"]')?.textContent).not.toContain("git");
});

test("a selected folder is what Choose hands back, and with none selected the open folder is", async () => {
  const chosen: string[] = [];
  await render("/srv/repos", (directory) => chosen.push(directory));
  expect(requested).toEqual(["/srv/repos"]);
  await fire(q("[data-folder-browser-choose]"), "click");
  expect(chosen).toEqual(["/srv/repos"]);
  await fire(q('[data-folder-browser-entry="/srv/repos/atlas"]'), "click");
  expect(q("[data-folder-browser-target]")?.textContent).toContain("/srv/repos/atlas");
  await fire(q("[data-folder-browser-choose]"), "click");
  expect(chosen).toEqual(["/srv/repos", "/srv/repos/atlas"]);
});

test("Up goes to the parent, and a folder outside the places says so", async () => {
  await render("/srv/repos/notes");
  expect(q("[data-folder-browser-list]")?.textContent).toContain("No folders here");
  await fire(q("[data-folder-browser-up]"), "click");
  expect(requested.at(-1)).toBe("/srv/repos");
  expect(entries()).toEqual(["/srv/repos/atlas", "/srv/repos/notes"]);

  if (root) await act(async () => root?.unmount());
  root = null;
  dom.document.body.replaceChildren();
  await render("/etc");
  expect(q("[data-folder-browser-notice]")?.textContent).toContain("outside the allowed places");
  expect((q("[data-folder-browser-choose]") as HTMLButtonElement | null)?.disabled).toBe(true);
});
