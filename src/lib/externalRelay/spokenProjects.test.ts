import { expect, test } from "bun:test";
import { messageWords, ownerSpelling, relayLanguage, spokenForm, spokenProjectMatches } from "./spokenProjects";

function directory(labels: Record<string, string>, extra: Record<string, string[]> = {}) {
  const names = new Map<string, Set<string>>();
  for (const [project, label] of Object.entries(labels)) {
    names.set(project, new Set([project]));
    names.set(label.toLowerCase(), new Set([...(names.get(label.toLowerCase()) ?? []), project]));
  }
  for (const [spelling, projects] of Object.entries(extra)) names.set(spelling, new Set(projects));
  return { names, labels: new Map(Object.entries(labels)), canonical: (project: string) => project };
}

const projects = directory({ "repo-atlas": "AtlasCompose", "repo-orbit": "Orbit", "repo-ledger": "ledger-sync" });
const all = new Set(["repo-atlas", "repo-orbit", "repo-ledger"]);

test("Latin, Ukrainian and Russian spellings reach one sound-alike form", () => {
  expect(spokenForm("Atlas")).toBe(spokenForm("Атлас"));
  expect(spokenForm("Cerulean")).toBe(spokenForm("Церулеан"));
  expect(spokenForm("Мерідія")).toBe(spokenForm("Меридия"));
  expect(spokenForm("Meridia")).toBe(spokenForm("Мерідія"));
  expect(spokenForm("Cinderia")).toBe(spokenForm("Сіндерія"));
  expect(spokenForm("Orbit")).toBe(spokenForm("Орбіт"));
  expect(spokenForm("Orbit")).toBe(spokenForm("Орбит"));
  expect(spokenForm("Beacon")).toBe(spokenForm("Бікон"));
  expect(spokenForm("Beacon")).toBe(spokenForm("Бикон"));
});

for (const [said, expected] of [
  ["Атлас, у режимі звітів", ["repo-atlas"]],
  ["Атласу передай", ["repo-atlas"]],
  ["в Атласі", ["repo-atlas"]],
  ["atlascompose", ["repo-atlas"]],
  ["Atlas Compose", ["repo-atlas"]],
  ["Орбит", ["repo-orbit"]],
  ["в Орбіт, будь ласка", ["repo-orbit"]],
  ["ledger sync", ["repo-ledger"]],
  ["Атлас або Орбіт", ["repo-atlas", "repo-orbit"]],
  ["Атлас Компоуз або Орбіт", ["repo-atlas", "repo-orbit"]],
  ["Атласний", []],
  ["щось інше", []],
  ["@atlas_bot передай", []],
  ["/atlas", []],
  ["", []],
] as const) test(`${JSON.stringify(said)} names ${JSON.stringify(expected)}`, () => {
  expect(spokenProjectMatches(said, projects, all)).toEqual([...expected]);
});

test("only allowed projects can fit, and keys or paths are never spoken names", () => {
  expect(spokenProjectMatches("Атлас", projects, new Set(["repo-orbit"]))).toEqual([]);
  const key = "repo-0123456789abcdef0123456789abcdef";
  const withPath = directory({ [key]: "Zephyr" }, { "/srv/atlas": [key], "repo-1234567": [key] });
  expect(spokenProjectMatches("atlas", withPath, new Set([key]))).toEqual([]);
  expect(spokenProjectMatches(`${key} repo-1234567`, withPath, new Set([key]))).toEqual([]);
  expect(spokenProjectMatches("Зефір", withPath, new Set([key]))).toEqual([key]);
});

test("a generic leading word names no project", () => {
  const keys = directory({ "project-a": "project-a", "project-b": "project-b", "repo-c": "Service Desk" });
  expect(spokenProjectMatches("unknown project", keys, new Set(["project-a", "project-b", "repo-c"]))).toEqual([]);
  expect(spokenProjectMatches("сервіс", keys, new Set(["project-a", "project-b", "repo-c"]))).toEqual([]);
  expect(spokenProjectMatches("Сервіс Деск", keys, new Set(["project-a", "project-b", "repo-c"]))).toEqual(["repo-c"]);
});

test("a leading word fits every project it heads, so the caller asks", () => {
  const twins = directory({ "repo-a": "AtlasCompose", "repo-b": "Atlas Docs" });
  expect(spokenProjectMatches("Атлас", twins, new Set(["repo-a", "repo-b"]))).toEqual(["repo-a", "repo-b"]);
  expect(spokenProjectMatches("Атлас Докс", twins, new Set(["repo-a", "repo-b"]))).toEqual(["repo-b"]);
});

test("whole-name fallback rejects unsupported words instead of dropping them", () => {
  expect(spokenProjectMatches("AtlasCompose 报告已就绪", projects, all, { wholeName: true })).toEqual([]);
  expect(spokenProjectMatches("Атлас 报告", projects, all, { wholeName: true })).toEqual([]);
  expect(spokenProjectMatches("AtlasCompose", projects, all, { wholeName: true })).toEqual(["repo-atlas"]);
});

test("mentions and links say nothing", () => {
  expect(messageWords("@Relay_bot https://example.invalid/atlas Атлас")).toEqual([spokenForm("Атлас")]);
});

test("the owner's own spelling names the project in a shared chat", () => {
  expect(ownerSpelling("Атласу, будь ласка", "AtlasCompose")).toBe("Атласу");
  expect(ownerSpelling("@atlas_bot щось", "AtlasCompose")).toBeNull();
});

for (const [texts, language] of [
  [["@Relay_bot", "Передай оркестратору, що звіт порожній"], "uk"],
  [["Передай, что отчёт пустой"], "ru"],
  [["Передай оркестратору"], "uk"],
  [["Please pass this on"], "en"],
  [["@Relay_bot", null, ""], "en"],
] as const) test(`${JSON.stringify(texts)} is answered in ${language}`, () => {
  expect(relayLanguage(texts)).toBe(language);
});

test("a text without words keeps the fallback language", () => {
  expect(relayLanguage(["@Relay_bot"], "uk")).toBe("uk");
});
