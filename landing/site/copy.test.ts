import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import { telemetryNotice } from "../../bin/telemetry-notice.mjs";
import { lessonTextLength, RULE_MAX_CHARS, RULE_MIN_CHARS, WHY_MAX_CHARS } from "../../src/lib/memory/roleTypes";
import { buildRoleMemory, EXAMPLE_RULES } from "./demo/world";

export function installPrompt(agent: string, lang = "en"): string {
  const context = { window: { DLG: {} as { copy?: { prompt: (agent: string, lang: string) => string } } } };
  vm.runInNewContext(fs.readFileSync(new URL("./copy.js", import.meta.url), "utf8"), context);
  return context.window.DLG.copy!.prompt(agent, lang);
}

for (const agent of ["claude", "codex"]) {
  test(`${agent} prompt verifies CLI before start, fixes PATH and registers MCP afterwards`, () => {
    const prompt = installPrompt(agent);
    expect(prompt.indexOf(`${agent} --version`)).toBeLessThan(prompt.indexOf("bun add -g delegatus-cli"));
    expect(prompt).toContain('export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"');
    expect(prompt).toContain('export BUN_INSTALL="$HOME/.bun"');
    expect(prompt).toContain(`${agent} mcp add viewer`);
    expect(prompt).toContain('-- "$(command -v bun)" "$HOME/.bun/bin/delegatus-mcp"');
    expect(prompt.indexOf(`${agent} mcp add viewer`)).toBeGreaterThan(prompt.indexOf("nohup"));
    const ukrainian = installPrompt(agent, "uk");
    expect(prompt).toContain(`At the end of the install, show the user: ${telemetryNotice.en}`);
    expect(ukrainian).toContain(`Наприкінці встановлення покажи користувачеві: ${telemetryNotice.uk}`);
    expect(ukrainian.endsWith("\n\nВідповідай українською.")).toBe(true);
    expect(ukrainian.slice(0, ukrainian.indexOf("Наприкінці встановлення"))).toBe(prompt.slice(0, prompt.indexOf("At the end of the install")));
  });
}
for (const agent of ["claude", "codex"]) {
  test(`${agent} prompt sets up WSL 2 itself on native Windows instead of stopping`, () => {
    for (const lang of ["en", "uk"]) {
      const prompt = installPrompt(agent, lang);
      const flat = prompt.replace(/\s+/g, " ");
      expect(flat).toContain("On native Windows, run `wsl --list --verbose`");
      expect(flat).toContain("distribution at version 2");
      expect(flat).toContain("from an elevated Windows PowerShell and ask me to approve the Windows prompt");
      expect(flat).toContain("`wsl --install` on a fresh setup");
      expect(flat).toContain("`wsl --install -d Ubuntu` if WSL exists without a distribution");
      expect(flat).not.toContain("wsl --status");
      expect(flat).toContain("a reboot may be needed and continue after it as the regular Linux user");
      expect(flat).toContain("finish any first-run account prompt");
      expect(flat).toContain("Once its Linux shell launches, run every step above inside WSL 2");
      expect(flat).toContain("without asking me to do it by hand");
      expect(prompt).not.toContain("stop after step 1");
      expect(prompt).not.toContain("tell me to run this inside WSL 2");
    }
  });
}
test("desktop-specific advice names only the verified Codex bundle and Claude separate installer", () => {
  expect(installPrompt("claude")).toContain("Claude Desktop requires a separate Claude Code CLI");
  expect(installPrompt("codex")).toContain("/Applications/Codex.app/Contents/Resources/codex");
  expect(installPrompt("codex")).toContain('curl -fsSL https://chatgpt.com/codex/install.sh -o "$installer" && sh "$installer" </dev/null');
  expect(installPrompt("codex")).not.toContain("bun add -g @openai/codex");
});

function strings(): Record<string, Record<string, string>> {
  const context = { window: { DLG: {} as { copy?: { strings: Record<string, Record<string, string>> } } } };
  vm.runInNewContext(fs.readFileSync(new URL("./copy.js", import.meta.url), "utf8"), context);
  return context.window.DLG.copy!.strings;
}

test("footer offers either CLI and narrates the install in the prompt's order", () => {
  const { en, uk } = strings();
  expect(en["foot.line"]).toContain("Claude Code or Codex");
  expect(uk["foot.line"]).toContain("Claude Code або Codex");
  expect(en["foot.does"]).toContain("installs and starts Delegatus on this machine, connects itself to it");
  expect(uk["foot.does"]).toContain("встановить і запустить Delegatus на цій машині, підключиться до нього");
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  for (const key of ["foot.line", "foot.does"]) expect(html).toContain(`data-i18n="${key}">${en[key]}</p>`);
});

/* The approved round-3 page, which the hero and the sections above the frames copy word for word. */
const PROTOTYPE = new URL("../../docs/design/prototypes/landing-video/round-3/", import.meta.url);
function prototypeText(file: string): string {
  const html = fs.readFileSync(new URL(file, PROTOTYPE), "utf8");
  const attributes = [...html.matchAll(/(?:aria-label|alt|content)="([^"]*)"/g)].map((match) => match[1]!);
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "");
  return [text, ...attributes].join(" | ")
    .replace(/&nbsp;/g, " ").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/[ \t\n]+/g, " ");
}

test("the hero, the film, the four items, the board and the install heading are the approved page's words", () => {
  const all = strings();
  const files = { en: "film.html", uk: "film-uk.html" } as const;
  const player = fs.readFileSync(new URL("player.js", PROTOTYPE), "utf8");
  for (const lang of ["en", "uk"] as const) {
    const approved = prototypeText(files[lang]);
    const keys = Object.keys(all[lang]!).filter((key) => /^(meta\.title|nav\.(skip|label|why|board|install)|hero\.|film\.|merge\.|board\.|start\.)/.test(key));
    expect(keys.length).toBeGreaterThan(40);
    for (const key of keys) {
      const text = all[lang]![key]!.replace(/[ \t\n]+/g, " ");
      /* The caption track's name is the prototype player's. */
      expect(key === "film.track" ? player : approved, `${lang} ${key}`).toContain(text);
    }
  }
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  expect(html).toContain(`<title>${all.en!["meta.title"]}</title>`);
  for (const key of ["hero.title", "hero.sub", "merge.p1", "board.text", "start.text"]) {
    expect(html, key).toContain(`data-i18n="${key}">${all.en![key]}<`);
  }
});

test("the description fits a search snippet and the page's fallback matches", () => {
  const { en, uk } = strings();
  for (const lang of [en, uk]) {
    expect(lang["meta.description"].length).toBeLessThanOrEqual(155);
    expect(lang["meta.description"]).toMatch(/Free and open source|Безкоштовно, з відкритим кодом/);
  }
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  expect(html).toContain(`<meta name="description" content="${en["meta.description"]}">`);
});

test("every string the page and its scripts name exists in both languages", () => {
  const { en, uk } = strings();
  expect(Object.keys(uk).sort()).toEqual(Object.keys(en).sort());
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const scripts = ["film.js", "main.js"].map((file) => fs.readFileSync(new URL(`./${file}`, import.meta.url), "utf8")).join("\n");
  const named = [
    ...[...html.matchAll(/data-i18n(?:-aria|-alt)?="([^"]+)"/g)].map((match) => match[1]!),
    ...[...scripts.matchAll(/strings\[\w+\]\["([^"]+)"\]/g)].map((match) => match[1]!),
    ...[...scripts.matchAll(/\bt\("([^"]+)"\)/g)].map((match) => match[1]!),
  ];
  expect(named.length).toBeGreaterThan(60);
  expect(named).toContain("film.track");
  for (const key of named) {
    expect(en[key], key).toBeString();
    expect(uk[key], key).toBeString();
  }
});

test("a phone frame takes no touch outside full screen and no script scrolls the page for it", () => {
  const main = fs.readFileSync(new URL("./main.js", import.meta.url), "utf8");
  const demo = fs.readFileSync(new URL("./demo/demo.tsx", import.meta.url), "utf8");
  /* The browser scrolls the page over a frame only while the frame is not the touch target. */
  expect(main).toContain('const touchQuery = matchMedia("(hover: none) and (pointer: coarse)");');
  expect(main).toContain('live.iframe.style.pointerEvents = phone && touchQuery.matches && !full ? "none" : "";');
  expect(main).toContain('touchQuery.addEventListener("change", relayout);');
  /* The forwarding that wrote the page's scroll position from a finger read inside a moving frame is gone. */
  for (const source of [main, demo]) {
    expect(source).not.toContain("dlg:vertical");
    expect(source).not.toMatch(/scrollBy\(/);
  }
  expect(demo).not.toContain('"touchmove"');
});

test("the memory frame's example rules fit the product's limits in both languages and cover every level", () => {
  for (const [key, { rule, why }] of Object.entries(EXAMPLE_RULES)) {
    for (const text of rule) {
      expect(lessonTextLength(text), `${key} rule`).toBeLessThanOrEqual(RULE_MAX_CHARS);
      expect(lessonTextLength(text), `${key} rule`).toBeGreaterThanOrEqual(RULE_MIN_CHARS);
    }
    for (const text of why) expect(lessonTextLength(text), `${key} why`).toBeLessThanOrEqual(WHY_MAX_CHARS);
    /* Cleaned for a public page: no paths, no rule ids, no handles. */
    for (const text of [...rule, ...why]) expect(text, key).not.toMatch(/[/\\~@]|\br_[0-9a-f]{6,}/);
  }
  for (const lang of ["en", "uk"] as const) {
    const scopes = buildRoleMemory(lang, 1_800_000_000).scopes;
    expect(new Set(scopes.map((scope) => scope.kind))).toEqual(new Set(["role", "project", "machine"]));
    const active = scopes.flatMap((scope) => scope.active);
    expect(active.length).toBeGreaterThanOrEqual(4);
    expect(active.length).toBeLessThanOrEqual(8);
    expect(new Set(scopes.filter((scope) => scope.kind === "role").map((scope) => scope.roleId))).toEqual(new Set(["orchestrator", "builder", "reviewer"]));
  }
});

test("the new sections' fallback text is the English copy", () => {
  const { en } = strings();
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  for (const key of Object.keys(en).filter((name) => /^(auto|mem|use)\.(title|c\d|tab\d|note)$/.test(name))) {
    expect(html, key).toContain(`data-i18n="${key}">${en[key]}<`);
  }
});

test("both app downloads link to one official release and name their platform and file", () => {
  const { en, uk } = strings();
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const links = Object.fromEntries([...html.matchAll(/data-download="(\w+)" href="([^"]+)"/g)].map((match) => [match[1]!, match[2]!]));
  expect(Object.keys(links).sort()).toEqual(["deb", "mac"]);
  const shown = /\/releases\/download\/v(\d+\.\d+\.\d+)\//.exec(links.mac ?? "")?.[1];
  expect(shown).toMatch(/^\d+\.\d+\.\d+$/);
  const release = `https://github.com/Latand/delegatus/releases/download/v${shown}/`;
  /* The names publish.yml attaches; a copy of an installer elsewhere would break the prefix. */
  expect(links.mac).toBe(`${release}Delegatus-${shown}-mac.dmg`);
  expect(links.deb).toBe(`${release}delegatus_${shown}_all.deb`);
  /* A no-break space keeps each format with its platform when the label wraps. */
  expect(en["app.mac"]).toBe("Download for macOS\u00a0(.dmg)");
  expect(en["app.deb"]).toBe("Download for Debian/Ubuntu\u00a0(.deb)");
  expect(uk["app.mac"]).toEndWith(" macOS\u00a0(.dmg)");
  expect(uk["app.deb"]).toEndWith(" Debian/Ubuntu\u00a0(.deb)");
  for (const key of ["app.lead", "app.mac", "app.macNeeds", "app.deb", "app.debNeeds", "app.firstOpen"]) {
    expect(html, key).toContain(`data-i18n="${key}">${en[key]}<`);
  }
});
