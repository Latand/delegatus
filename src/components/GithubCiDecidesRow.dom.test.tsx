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
const stored = (enabled: boolean, publicationHook: boolean | null = true, github: string | null = null) => ({ githubCiDecides: { enabled, changedAt: null, changedBy: null }, publicationHook, github });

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

async function mount(variant: "menu" | "sheet", project = "repo-gated") {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<GithubCiDecidesRow project={project} variant={variant} />));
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
      expect(line()).toBe(translate(locale, "projectSettings.githubCiDecides.saving"));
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

for (const code of ["operator_only", "workspace_denied", "workspace_forbidden"]) {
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

const reopen = async (variant: "menu" | "sheet", project: string) => {
  await act(async () => root.unmount()); host.remove();
  await mount(variant, project);
};

for (const variant of ["menu", "sheet"] as const) {
  for (const [name, status, saved] of [["saved", 200, true], ["refused", 403, false]] as const) {
    const answer = () => saved ? json(stored(true)) : json({ code: "operator_only" }, status);
    const settled = () => {
      expect(control().getAttribute("aria-checked")).toBe(String(saved));
      expect(line()).toBe(translate("en", saved ? "projectSettings.githubCiDecides.on" : "settings.legatus.ownerOnly"));
    };

    test(`a ${variant} reopened during a save shows it pending, then ${name}`, async () => {
      setLocale("en");
      let enabled = false;
      const server = serve(() => json(stored(enabled)));
      const project = `reopened-${name}-${variant}`;
      await mount(variant, project);
      await click();
      await reopen(variant, project);
      expect(line()).toBe(translate("en", "projectSettings.githubCiDecides.saving"));
      expect(control().disabled).toBe(true);
      await click();
      expect(server.writes).toHaveLength(1);
      enabled = saved;
      await server.reply(answer());
      settled();
    });

    test(`a save ${name} while the ${variant} is closed shows on the next open`, async () => {
      setLocale("en");
      let enabled = false;
      const server = serve(() => json(stored(enabled)));
      const project = `closed-${name}-${variant}`;
      await mount(variant, project);
      await click();
      await act(async () => root.unmount()); host.remove();
      enabled = saved;
      await server.reply(answer());
      await mount(variant, project);
      settled();
      /* Seen once: the following open reads the stored value alone. */
      await reopen(variant, project);
      expect(line()).toBe(translate("en", saved ? "projectSettings.githubCiDecides.on" : "projectSettings.githubCiDecides.off"));
    });
  }
}

test("a read that a save overtook does not bring the old value back", async () => {
  setLocale("en");
  const reads: ((value: Response) => void)[] = [];
  let held = false;
  let release!: (value: Response) => void;
  globalThis.fetch = (async (_url, init) => {
    if (init?.method) return new Promise<Response>(resolve => { release = resolve; });
    return held ? new Promise<Response>(resolve => reads.push(resolve)) : json(stored(false));
  }) as typeof fetch;
  await mount("menu", "overtaken");
  await click();
  held = true;
  await reopen("menu", "overtaken");
  await act(async () => release(json(stored(true))));
  await act(async () => reads.shift()!(json(stored(false))));
  expect(control().getAttribute("aria-checked")).toBe("true");
});

test("the row is absent where the publisher cannot apply the switch", async () => {
  setLocale("en");
  serve(() => json(stored(false, false, "acme/widgets")));
  await mount("menu", "unsupported-off");
  expect(host.innerHTML).toBe("");
});

test("a switch left on where it cannot apply says so, and leaves once turned off", async () => {
  setLocale("en");
  const server = serve(() => json(stored(true, false)));
  await mount("menu", "unsupported-on");
  expect(control().getAttribute("aria-checked")).toBe("true");
  expect(line()).toBe(translate("en", "projectSettings.githubCiDecides.unsupported"));
  await click();
  await server.reply(json(stored(false, false)));
  expect(server.writes).toEqual([{ project: "unsupported-on", githubCiDecides: false }]);
  expect(host.innerHTML).toBe("");
});

test("with no checkout on record the row takes the merge switch's GitHub condition", async () => {
  setLocale("en");
  serve(() => json(stored(false, null, "acme/widgets")));
  await mount("menu", "unrecorded-github");
  expect(control().getAttribute("aria-checked")).toBe("false");
  await act(async () => root.unmount()); host.remove();
  serve(() => json(stored(false, null)));
  await mount("menu", "unrecorded-local");
  expect(host.innerHTML).toBe("");
});

test("an unanswered or failed read draws no row", async () => {
  serve(() => json({ error: "unavailable" }, 500));
  await mount("sheet", "unread");
  expect(host.innerHTML).toBe("");
});
