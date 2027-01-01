import { afterAll, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { FILES_AUTHORITY_HEADER, filesAuthorityStamp, workspacesAuthority } from "@/lib/filesAuthority";
import type { TeamView, WorkspacesView } from "@/lib/team/contract";

const dom = new Window({ url: "http://localhost/#p=atlas", width: 390, height: 844 });
const globals = globalThis as Record<string, unknown>;
const overrides = {
  window: dom, document: dom.document, location: dom.location, sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  Node: dom.Node, HTMLElement: dom.HTMLElement, navigator: dom.navigator, Event: dom.Event, matchMedia: () => ({ matches: true }),
  fetch: (url: string) => answer(url),
};
const original = Object.getOwnPropertyDescriptors(globalThis);
Object.assign(globals, overrides);
Object.defineProperty(dom.document, "hidden", { value: false });

const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { BootShell } = await import("./BootShell");
// Hold the dashboard at the actual phone shell for the whole read.
mock.module("./Viewer", () => ({ Viewer: BootShell }));
const { ViewerStart } = await import("./ViewerStart");
const { setTeamViewForTests } = await import("./team/teamClient");
const { setWorkspacesForTests } = await import("./team/workspacesClient");
const owner = { id: "first", role: "owner" as const };
const member = { id: "second", role: "member" as const };
const scope = (reader: typeof owner | typeof member, reach = "initial"): WorkspacesView => ({
  mode: "team", reader, canManage: reader.role === "owner", workspaces: [], reach,
});
const stamp = (view: WorkspacesView) => {
  const authority = workspacesAuthority(view)!;
  return filesAuthorityStamp(authority.owner, authority.signature);
};
function confirm(reader: typeof owner | typeof member) {
  setTeamViewForTests({ mode: "team", me: reader, members: [] } as unknown as TeamView);
  setWorkspacesForTests(scope(reader));
}
let answer: (url: string) => Promise<Response>;

afterAll(async () => {
  mock.restore();
  await dom.happyDOM.close();
  for (const key of Object.keys(overrides)) {
    if (original[key]) Object.defineProperty(globalThis, key, original[key]!);
    else delete globals[key];
  }
});

test.each(["pending", "visible", "reach", "wrong stamp", "missing stamp"])("a phone opening follows its confirmed reader (%s)", async mode => {
  confirm(owner);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let asked = false;
  answer = async url => {
    if (!url.includes("view=phone-cards")) return new Response(null, { status: 404 });
    asked = true;
    await held;
    return Response.json({ project: "atlas", status: "assigned", cards: [{
      key: "card", title: "Private shipment", href: "#task=shipment", frame: null, badges: [],
      rows: [{ t: "Hidden instructions" }], foot: [],
    }] }, { headers: mode === "missing stamp" ? {} : { [FILES_AUTHORITY_HEADER]: stamp(scope(mode === "wrong stamp" ? member : owner)) } });
  };
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  const settle = async () => {
    await held;
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  try {
    flushSync(() => root.render(<ViewerStart />));
    expect(asked).toBe(true);
    if (mode === "pending") flushSync(() => confirm(member));
    release();
    await settle();
    if (mode === "visible" || mode === "reach") {
      expect(host.querySelector("[data-first-link]")?.textContent).toContain("Private shipment");
      expect(host.textContent).toContain("Hidden instructions");
      flushSync(() => mode === "reach" ? setWorkspacesForTests(scope(owner, "changed")) : confirm(member));
    }
    expect(host.querySelector("[data-first-link]")).toBeNull();
    expect(host.textContent).not.toContain("Private shipment");
    expect(host.textContent).not.toContain("Hidden instructions");
    flushSync(() => confirm(owner));
    expect(host.querySelector("[data-first-link]")).toBeNull();
  } finally {
    release();
    flushSync(() => root.unmount());
    host.remove();
  }
});

test.each(["board", "conversation"])("the shell starts identity discovery only for the project board (%s)", async mode => {
  const project = `dir-${"a".repeat(32)}`;
  dom.localStorage.setItem("llvProject", project);
  dom.location.hash = mode === "board" ? "#p=" + project : "#c=other";
  confirm(owner);
  const reads: string[] = [];
  answer = async url => {
    if (url.startsWith("/api/orchestrator/seat?")) reads.push(url);
    return new Response(null, { status: 404 });
  };
  const host = dom.document.createElement("div");
  const root = createRoot(host as unknown as HTMLElement);
  try {
    flushSync(() => root.render(<ViewerStart />));
    expect(reads).toEqual(mode === "board" ? [`/api/orchestrator/seat?project=${project}&view=identity`] : []);
  } finally {
    flushSync(() => root.unmount());
    dom.localStorage.removeItem("llvProject");
    dom.location.hash = "#p=atlas";
  }
});
