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

test.each(["matching", "different", "navigation", "sign out"])("a project link asks before either reader answer (%s)", async mode => {
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  const asks: string[] = [];
  answer = async url => {
    asks.push(url);
    return Response.json({ project: "atlas", status: "assigned", cards: [{
      key: "card", title: "Member shipment", href: "#task=shipment", frame: null, badges: [], rows: [], foot: [],
    }] }, { headers: { [FILES_AUTHORITY_HEADER]: stamp(scope(member)) } });
  };
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  try {
    flushSync(() => root.render(<ViewerStart />));
    expect(asks.filter(url => url.includes("view=phone-cards"))).toHaveLength(1);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(host.textContent).not.toContain("Member shipment");
    if (mode === "navigation") dom.dispatchEvent(new dom.Event("hashchange"));
    if (mode === "sign out") flushSync(() => setTeamViewForTests(null, true));
    flushSync(() => confirm(mode === "different" ? owner : member));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(host.textContent?.includes("Member shipment")).toBe(mode === "matching");
    flushSync(() => confirm(owner));
    flushSync(() => confirm(member));
    expect(host.textContent).not.toContain("Member shipment");
    expect(asks.filter(url => url.includes("view=phone-cards"))).toHaveLength(1);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
