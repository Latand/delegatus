import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { createPart } from "@/lib/client/part";
import { translate } from "@/lib/i18n";

/* A dialog that downloads when it is opened: what stands in its place, where
   the keyboard is, and what a failed download offers. */

const dom = new Window({ url: "http://127.0.0.1:8899/", width: 1280, height: 800 });
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
});
const realFetch = globalThis.fetch;

const { LateDialog } = await import("./LateDialog");
const { onDemand } = await import("./onDemand");
const { useModalLayer } = await import("@/components/modalLayer");
const en = (key: Parameters<typeof translate>[1]) => translate("en", key);

type DialogProps = { onClose: () => void };
function RealDialog({ onClose }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  useModalLayer({ containerRef: ref, onClose });
  return <div ref={ref} role="dialog" aria-label="Real" tabIndex={-1}><button type="button">Inside</button></div>;
}

/** A page with one button that opens a dialog, over a download the test answers. */
async function page() {
  const asks: { arrive: () => void; fail: (cause: unknown) => void }[] = [];
  const Late = onDemand<DialogProps>(
    createPart(() => new Promise((resolve, reject) => { asks.push({ arrive: () => resolve(RealDialog), fail: reject }); })),
    ({ props, failure }) => <LateDialog title="Coming" box="" failure={failure} onClose={props.onClose} />,
  );
  function Page() {
    const [open, setOpen] = useState(false);
    return <><button type="button" id="opener" onClick={() => setOpen(true)}>Open</button>{open ? <Late onClose={() => setOpen(false)} /> : null}</>;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(<Page />); });
  mounted = root;
  return { asks, open: () => act(async () => { opener().focus(); opener().click(); }) };
}
let mounted: Root | null = null;
const opener = () => document.getElementById("opener") as HTMLElement;
const dialogs = () => [...document.querySelectorAll("[role=dialog]")].map((node) => node.getAttribute("aria-label"));
const within = (selector: string) => document.querySelector<HTMLElement>(`[role=dialog] ${selector}`)!;
const press = (key: string, shiftKey = false) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, cancelable: true })); });
const settle = (run: () => void) => act(async () => { run(); await new Promise((done) => setTimeout(done, 0)); });

afterEach(async () => {
  await act(async () => { mounted?.unmount(); });
  mounted = null;
  document.body.innerHTML = "";
  globalThis.fetch = realFetch;
});

test("a frame stands at once, and the dialog that replaces it gives focus back to what opened it", async () => {
  const { asks, open } = await page();
  expect(asks).toHaveLength(0);
  await open();
  expect(dialogs()).toEqual(["Coming"]);
  expect(within(".animate-pulse, [data-skeleton], [aria-hidden]")).not.toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Coming");

  await settle(asks[0]!.arrive);
  expect(dialogs()).toEqual(["Real"]);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Real");
  await press("Escape");
  expect(dialogs()).toEqual([]);
  expect(document.activeElement).toBe(opener());

  /* The next opening has nothing to wait for. */
  await open();
  expect(dialogs()).toEqual(["Real"]);
  expect(asks).toHaveLength(1);
});

test("the frame holds Tab, and Escape or × closes it with focus back on the opener", async () => {
  const { asks, open } = await page();
  await open();
  /* × is the frame's one control: Tab goes round to it from both ends, and from outside. */
  const close = within("button");
  await press("Tab", true);
  expect(document.activeElement).toBe(close);
  await press("Tab");
  expect(document.activeElement).toBe(close);
  opener().focus();
  await press("Tab");
  expect(document.activeElement).toBe(close);
  await press("Escape");
  expect(dialogs()).toEqual([]);
  expect(document.activeElement).toBe(opener());
  await open();
  await act(async () => { within("button").click(); });
  expect(dialogs()).toEqual([]);
  expect(document.activeElement).toBe(opener());
  expect(asks).toHaveLength(1);

  /* A dialog closed while it downloads does not open by itself when it arrives. */
  await settle(asks[0]!.arrive);
  expect(dialogs()).toEqual([]);
});

test("a failed download says so in the frame, and Retry downloads again", async () => {
  const { asks, open } = await page();
  await open();
  await settle(() => asks[0]!.fail(new Error("offline")));
  expect(dialogs()).toEqual(["Coming"]);
  const notice = within("[data-load-failure]");
  expect(notice.textContent).toContain(en("load.failed"));
  await act(async () => { notice.querySelector("button")!.click(); });
  expect(document.querySelector("[data-load-failure]")).toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Coming");
  expect(asks).toHaveLength(2);
  await settle(asks[1]!.arrive);
  expect(dialogs()).toEqual(["Real"]);
});

test("a file that left the server with an update asks for a reload", async () => {
  const { asks, open } = await page();
  const looked: string[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => { looked.push(`${init?.method} ${String(input)}`); return new Response(null, { status: 404 }); }) as typeof fetch;
  await open();
  await settle(() => asks[0]!.fail(Object.assign(new Error("Loading chunk 7 failed"), { name: "ChunkLoadError", request: "http://127.0.0.1:8899/_next/static/chunks/7.js" })));
  await settle(() => {});
  expect(looked).toEqual(["HEAD http://127.0.0.1:8899/_next/static/chunks/7.js"]);
  const notice = within("[data-load-failure]");
  expect(notice.getAttribute("data-load-failure")).toBe("outdated");
  expect(notice.textContent).toContain(en("load.outdated"));
  expect(notice.querySelector("button")!.textContent?.trim()).toBe(en("selfUpdate.reconnect.reload"));
});
