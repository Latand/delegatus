import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate } from "@/lib/i18n";
import { GithubCiDecidesRow } from "./GithubCiDecidesRow";

const dom = new Window({ url: "http://localhost/" });
installActEnv();
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, HTMLElement: dom.HTMLElement, Node: dom.Node, Event: dom.Event });
const realFetch = globalThis.fetch;
let root: Root;
let host: HTMLDivElement;
afterEach(async () => { if (root) await act(async () => root.unmount()); host?.remove(); globalThis.fetch = realFetch; });

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const stored = (enabled: boolean, publicationHook = true) => ({ githubCiDecides: { enabled, changedAt: null, changedBy: null }, publicationHook });

/** The route as the row sees it: one read, and each write held until the case answers it. */
function serve(read: () => Response) {
  const writes: unknown[] = [];
  const replies: ((value: Response) => void)[] = [];
  globalThis.fetch = (async (_url, init) => {
    if (!init?.method) return read();
    writes.push(JSON.parse(init.body as string));
    return new Promise<Response>(resolve => replies.push(resolve));
  }) as typeof fetch;
  return { writes, reply: (value: Response) => act(async () => replies.shift()!(value)) };
}

async function mount(variant: "menu" | "sheet") {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<GithubCiDecidesRow project="repo-gated" variant={variant} />));
}
const control = () => host.querySelector<HTMLButtonElement>("[data-github-ci-decides-switch]")!;
const line = () => host.querySelector('[role="status"]')!.textContent;
const click = () => act(async () => { control().click(); });

for (const locale of ["en", "uk"] as const) {
  for (const variant of ["menu", "sheet"] as const) {
    test(`${variant} reads the saved value, saves at once and says each state (${locale})`, async () => {
      setLocale(locale);
      const server = serve(() => json(stored(false)));
      await mount(variant);
      expect(control().getAttribute("aria-checked")).toBe("false");
      expect(control().getAttribute("aria-label")).toBe(translate(locale, "projectSettings.githubCiDecides"));
      expect(line()).toBe(translate(locale, "projectSettings.githubCiDecides.off"));
      await click();
      expect(control().getAttribute("aria-checked")).toBe("true");
      expect(control().disabled).toBe(true);
      expect(server.writes).toEqual([{ project: "repo-gated", githubCiDecides: true }]);
      await server.reply(json(stored(true)));
      expect(control().disabled).toBe(false);
      expect(line()).toBe(translate(locale, "projectSettings.githubCiDecides.on"));
      await click();
      await server.reply(json(stored(false)));
      expect(server.writes.at(-1)).toEqual({ project: "repo-gated", githubCiDecides: false });
      expect(control().getAttribute("aria-checked")).toBe("false");
    });
  }
}

test("a failed save goes back with the message and can be tried again", async () => {
  setLocale("en");
  const server = serve(() => json(stored(false)));
  await mount("menu");
  await click();
  await server.reply(json({ error: "INTERNAL_ERROR" }, 500));
  expect(control().getAttribute("aria-checked")).toBe("false");
  expect(line()).toBe(translate("en", "projectSettings.mergeOnReview.failed"));
  expect(control().disabled).toBe(false);
  await click();
  await server.reply(json(stored(true)));
  expect(control().getAttribute("aria-checked")).toBe("true");
  expect(line()).toBe(translate("en", "projectSettings.githubCiDecides.on"));
});

for (const code of ["operator_only", "workspace_denied"]) {
  for (const variant of ["menu", "sheet"] as const) {
    test(`a refused write (${code}) is never shown as saved (${variant})`, async () => {
      setLocale("uk");
      const server = serve(() => json(stored(true)));
      await mount(variant);
      await click();
      await server.reply(json({ error: "refused", code }, 403));
      expect(control().getAttribute("aria-checked")).toBe("true");
      expect(line()).toBe(translate("uk", "settings.legatus.ownerOnly"));
      expect(control().disabled).toBe(true);
      await click();
      expect(server.writes).toHaveLength(1);
    });
  }
}

test("the row is absent without the publication hook, and stays where the switch is already on", async () => {
  setLocale("en");
  serve(() => json(stored(false, false)));
  await mount("menu");
  expect(host.innerHTML).toBe("");
  await act(async () => root.unmount()); host.remove();
  const server = serve(() => json(stored(true, false)));
  await mount("menu");
  expect(control().getAttribute("aria-checked")).toBe("true");
  await click();
  await server.reply(json(stored(false, false)));
  expect(control().getAttribute("aria-checked")).toBe("false");
});

test("an unanswered or failed read draws no row", async () => {
  serve(() => json({ error: "unavailable" }, 500));
  await mount("sheet");
  expect(host.innerHTML).toBe("");
});
