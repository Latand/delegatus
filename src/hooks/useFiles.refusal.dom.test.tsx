/**
 * A board the server refuses (docs/design/team-memory-and-workspaces.md §5.2).
 *
 * The unpinned read is refused when a placement lands while it is answered, so
 * that refusal is one moment's: the rows leave and the ordinary cadence brings
 * them back. A pinned transcript out of the member's reach is asked for once.
 */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

mock.module("./runtimeBus", () => ({
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => { throw new Error("the runtime is off here"); },
}));
const { resetFilesClientCacheForTests, useFiles } = await import("./useFiles");
const { setTeamViewForTests } = await import("@/components/team/teamClient");
const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event });

const nativeFetch = globalThis.fetch, nativeInterval = globalThis.setInterval;
const OWN = "/sessions/own.jsonl";
let asked: string[], refused: boolean, root: Root, polls: (() => void)[];

beforeEach(() => {
  resetFilesClientCacheForTests();
  asked = [];
  polls = [];
  refused = false;
  setTeamViewForTests({ mode: "team", me: { id: "m", name: "M", role: "member", color: "teal" }, members: [], methods: {} } as never);
  setWorkspacesForTests({ mode: "team", canManage: false, managedWorkspaceIds: [], workspaces: [{ id: "w", name: "W", color: "teal", createdAt: "", projects: ["alpha"] }] } as never);
  globalThis.fetch = mock(async (input: string) => {
    const url = String(input);
    if (!url.startsWith("/api/files")) return Response.json({});
    asked.push(url);
    if (refused || url.includes("foreign")) return Response.json({ code: "workspace_forbidden" }, { status: 403 });
    return Response.json({ files: [{ path: OWN }] }, { headers: { ETag: `"${asked.length}"` } });
  }) as never;
  /* The board's ten-second poll, run by hand. */
  globalThis.setInterval = ((run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 10_000) { polls.push(run); return 0 as never; }
    return nativeInterval(run, ms, ...rest as []);
  }) as never;
});
afterEach(() => {
  flushSync(() => root.unmount());
  globalThis.fetch = nativeFetch;
  globalThis.setInterval = nativeInterval;
  setTeamViewForTests(null);
  setWorkspacesForTests(null);
  document.body.replaceChildren();
});

function Board({ pin }: { pin?: string }) {
  const data = useFiles(undefined, pin);
  return <div data-denied={String(Boolean(data.workspaceDenied))}>{data.files[0]?.path ?? "empty"}</div>;
}
async function mounted(pin?: string): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(<Board pin={pin} />));
  await Bun.sleep(60);
  return host;
}

for (const [how, again] of [
  ["the next poll", () => { for (const poll of polls) poll(); }],
  ["Retry", () => { window.dispatchEvent(new Event("llv:files-changed")); }],
] as const) {
  test(`a refused board drops its rows and ${how} brings them back`, async () => {
    const host = await mounted();
    expect(host.textContent).toBe(OWN);
    refused = true;
    again();
    await Bun.sleep(60);
    expect(host.textContent).toBe("empty");
    expect(host.firstElementChild!.getAttribute("data-denied")).toBe("false");
    refused = false;
    const before = asked.length;
    again();
    await Bun.sleep(60);
    expect(asked.length).toBeGreaterThan(before);
    expect(host.textContent).toBe(OWN);
  });
}

test("a refused pin is asked for once", async () => {
  const host = await mounted("/sessions/foreign.jsonl");
  for (let round = 0; round < 3; round++) {
    for (const poll of polls) poll();
    window.dispatchEvent(new Event("llv:files-changed"));
    await Bun.sleep(30);
  }
  expect(asked.filter(url => url.includes("foreign"))).toHaveLength(1);
  expect(host.firstElementChild!.getAttribute("data-denied")).toBe("true");
  expect(host.textContent).toBe("empty");
});
