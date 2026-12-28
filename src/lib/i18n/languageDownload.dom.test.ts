import { beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";

import type { Dictionary, Locale } from "./core";

/* The browser holds one language at a time (`dictionaries.browser.ts`). These
   cases run the page's language state over a download the test answers. */

const dom = new Window({ url: "http://127.0.0.1:8899/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage });

const { bootEn, bootUk } = await import("./boot");
const { en } = await import("./en");
const { uk } = await import("./uk");
const FULL: Record<Locale, Dictionary> = { en, uk };
const BOOT: Record<Locale, Dictionary> = { en: bootEn, uk: bootUk };
const DICTS: Record<Locale, Dictionary> = { ...BOOT };

let asked: { locale: Locale; arrive: () => void; fail: () => void }[] = [];
mock.module("@/lib/i18n/dictionaries", () => ({
  DICTS,
  dictionaryReady: (locale: Locale) => DICTS[locale] === FULL[locale],
  loadDictionary: (locale: Locale) => new Promise<void>((resolve, reject) => {
    asked.push({ locale, arrive: () => { DICTS[locale] = FULL[locale]; resolve(); }, fail: () => reject(new Error("offline")) });
  }),
}));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { getLocale, resetLocaleForTests, setLocale, translate, useLanguage, useLocale } = await import("./index");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const settled = () => act(async () => { await Promise.resolve(); });

/* What a page shows: its own words once the language is here, the boot shell's before. */
function Page() {
  const { ready, failure } = useLanguage();
  const { t } = useLocale();
  return createElement("p", null, `${ready ? t("common.close") : t("dash.loadingBoard")}${failure ? ` | ${t("load.failed")}` : ""}`,
    failure ? createElement("button", { onClick: failure.retry }) : null);
}
async function mountPage() {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  dom.document.body.append(host as never);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Page)); });
  return { text: () => host.textContent, retry: () => act(async () => host.querySelector("button")!.click()), close: () => act(async () => { root.unmount(); host.remove(); }) };
}

beforeEach(() => {
  asked = [];
  Object.assign(DICTS, BOOT);
  dom.localStorage.clear();
  resetLocaleForTests();
});

test("a Ukrainian reader downloads Ukrainian alone, and reads the boot texts until it arrives", async () => {
  dom.localStorage.setItem("llv_lang", "uk");
  const page = await mountPage();
  expect(asked.map((file) => file.locale)).toEqual(["uk"]);
  expect(page.text()).toBe(bootUk["dash.loadingBoard"]);
  asked[0]!.arrive();
  await settled();
  expect(page.text()).toBe(uk["common.close"] as string);
  expect(asked).toHaveLength(1);
  await page.close();
});

test("the switch keeps the old language on screen until the new one is here", async () => {
  dom.localStorage.setItem("llv_lang", "en");
  const page = await mountPage();
  asked[0]!.arrive();
  await settled();
  await act(async () => { setLocale("uk"); });
  expect(page.text()).toBe(en["common.close"]);
  expect(getLocale()).toBe("en");
  /* A reload during the download already opens in the chosen language. */
  expect(dom.localStorage.getItem("llv_lang")).toBe("uk");
  asked[1]!.arrive();
  await settled();
  expect(page.text()).toBe(uk["common.close"] as string);
  expect(dom.document.documentElement.lang).toBe("uk");
  await page.close();
});

test("a failed first download says so in the reader's language, and Retry asks again", async () => {
  dom.localStorage.setItem("llv_lang", "uk");
  const page = await mountPage();
  asked[0]!.fail();
  await settled();
  expect(page.text()).toBe(`${bootUk["dash.loadingBoard"]} | ${bootUk["load.failed"]}`);
  await page.retry();
  expect(page.text()).toBe(bootUk["dash.loadingBoard"]);
  asked[1]!.arrive();
  await settled();
  expect(page.text()).toBe(uk["common.close"] as string);
  await page.close();
});

test("a failed switch leaves the page readable; switching back drops it", async () => {
  dom.localStorage.setItem("llv_lang", "en");
  const page = await mountPage();
  asked[0]!.arrive();
  await settled();
  await act(async () => { setLocale("uk"); });
  asked[1]!.fail();
  await settled();
  expect(page.text()).toBe(`${en["common.close"]} | ${en["load.failed"]}`);
  await act(async () => { setLocale("en"); });
  expect(page.text()).toBe(en["common.close"]);
  expect(dom.localStorage.getItem("llv_lang")).toBe("en");
  await page.close();
});

test("a language chosen over while it downloads changes nothing when it lands", async () => {
  dom.localStorage.setItem("llv_lang", "en");
  const page = await mountPage();
  asked[0]!.arrive();
  await settled();
  await act(async () => { setLocale("uk"); setLocale("en"); });
  asked[1]!.arrive();
  await settled();
  expect(page.text()).toBe(en["common.close"]);
  await page.close();
});

test("a line asked for in the absent language is drawn in the one that is here, never as its key", () => {
  DICTS.uk = uk;
  expect(translate("en", "mcp.call.kind.task")).toBe(uk["mcp.call.kind.task"] as string);
});
