import { expect, test } from "bun:test";
import path from "node:path";
import { ResolverFactory, CachedInputFileSystem } from "enhanced-resolve";
import fs from "node:fs";
import { JsConfigPathsPlugin } from "next/dist/build/webpack/plugins/jsconfig-paths-plugin";
import { PHASE_PRODUCTION_BUILD } from "next/constants";

import configureNext from "../../../next.config";

import { bootEn, bootUk } from "./boot";
import * as browser from "./dictionaries.browser";
import type * as server from "./dictionaries";
import { en } from "./en";
import { uk } from "./uk";

test("the browser's dictionaries stand in for the server's, and bring in one language each", async () => {
  const copy: typeof server = browser;
  expect(copy.DICTS).toEqual({ en: bootEn, uk: bootUk });
  for (const key of ["nav.overview", "rail.overview", "legatus.rail.row", "overview.needs", "overview.inProgress"] as const) {
    expect(copy.DICTS.en[key]).toBe(en[key]);
    expect(copy.DICTS.uk[key]).toBe(uk[key]);
  }
  expect(copy.dictionaryReady("uk")).toBe(false);
  const first = copy.loadDictionary("uk");
  expect(copy.loadDictionary("uk")).toBe(first);
  await first;
  expect(copy.dictionaryReady("uk")).toBe(true);
  expect(copy.DICTS.uk).toBe(uk);
  expect(copy.dictionaryReady("en")).toBe(false);
  expect(copy.DICTS.en).toEqual(bootEn);
  await copy.loadDictionary("en");
  expect(copy.DICTS.en).toBe(en);
});

/* Next resolves the `@/` paths ahead of the bundler's own replacements, so the
   replacement is asked for the way the build asks: through both. */
test("the browser build takes this file wherever the dictionaries are imported, and the server build does not", async () => {
  const root = path.resolve(import.meta.dir, "../../..");
  const resolved = (isServer: boolean, specifier: string) => {
    const config = { resolve: { alias: {} as Record<string, string> }, plugins: [] };
    configureNext(PHASE_PRODUCTION_BUILD).webpack!(config as never, { isServer, dev: true } as never);
    const resolver = ResolverFactory.createResolver({
      fileSystem: new CachedInputFileSystem(fs as never, 0),
      extensions: [".ts", ".tsx"],
      alias: config.resolve.alias,
      plugins: [new JsConfigPathsPlugin({ "@/*": ["./src/*"] }, { baseUrl: root, isImplicit: false }) as never],
    });
    return new Promise<string>((done, failed) => resolver.resolve({}, path.join(root, "src/lib/i18n"), specifier, {}, (error, file) => error ? failed(error) : done(path.basename(String(file)))));
  };
  expect(await resolved(false, "@/lib/i18n/dictionaries")).toBe("dictionaries.browser.ts");
  expect(await resolved(true, "@/lib/i18n/dictionaries")).toBe("dictionaries.ts");
  expect(await resolved(false, "@/lib/i18n/core")).toBe("core.ts");
});
