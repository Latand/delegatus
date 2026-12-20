import { expect, test } from "bun:test";
import { indexedProjectResolver, namedProjectDirectory, ProjectNameRefusal, resolveNamedProject } from "./nameResolution";

const FIRST = "repo-12345678" + "a".repeat(24);
const SECOND = "repo-12345678" + "b".repeat(24);

test("bulk project resolution retains exact, normalized, prefix and ambiguous name behavior", () => {
  const directory = namedProjectDirectory({ includeActiveSeats: false, lastCompletedCatalog: () => ({
    files: [
      { project: FIRST, projectName: "First project" },
      { project: SECOND, projectName: "Second project" },
      { project: FIRST, projectName: "Shared name" },
      { project: SECOND, projectName: "Shared name" },
    ],
    projectCatalog: [],
  }) });
  const resolve = indexedProjectResolver(directory);
  const outcome = (run: () => string) => {
    try { return { project: run() }; }
    catch (error) {
      if (!(error instanceof ProjectNameRefusal)) throw error;
      return { code: error.details.code, candidates: error.details.candidates };
    }
  };
  for (const name of [FIRST, SECOND, "First project", " First-project ", "SECOND_PROJECT", "Shared name",
    "unknown name", ...Array.from({ length: 25 }, (_, i) => FIRST.slice(0, 12 + i))]) {
    expect(outcome(() => resolve(name)), name).toEqual(outcome(() => resolveNamedProject(name, directory)));
  }
  expect(resolve("First project")).toBe(FIRST);
  expect(outcome(() => resolve("repo-12345678"))).toMatchObject({ code: "ambiguous_project", candidates: [FIRST, SECOND] });
});

test("every spelling the resolver indexes names the source keys that contributed it", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { recordProjectRemote } = await import("./aliases");
  const { projectAliasStore } = await import("./persistence");
  const { createManualProject } = await import("./curation");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "name-sources-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  try {
    const OWN = "repo-" + "1".repeat(32), CATALOG = "repo-" + "3".repeat(32), FILE = "repo-" + "4".repeat(32), REMOTE = "repo-" + "5".repeat(32);
    const manualRoot = path.join(root, "ManualWidgetsRoot"); fs.mkdirSync(manualRoot);
    const created = createManualProject("Manual Widgets", manualRoot);
    if (!created.ok) throw new Error(created.code);
    const MANUAL = created.entry.project;
    projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => ({
      next: { ...current, aliases: { ...current.aliases, "legacy-board": OWN, [MANUAL]: "middle-alias", "middle-alias": OWN,
        [CATALOG]: OWN, [FILE]: OWN, [REMOTE]: OWN } }, result: undefined }));
    recordProjectRemote({ project: REMOTE, canonicalRemote: "github.com/example/remote-widgets" });
    const directory = namedProjectDirectory({ includeActiveSeats: false,
      authorizedSeats: () => [{ project: OWN }], callerProject: () => OWN,
      lastCompletedCatalog: () => ({ files: [{ project: FILE, projectName: "Retained Widgets" }],
        projectCatalog: [{ project: CATALOG, displayName: "Catalog Widgets", projectRoot: path.join(root, "CatalogRepo") }] }) }, ["dir-" + "6".repeat(32)]);
    // Each source kind resolves to the selected project and names its own key.
    for (const [spelling, source] of [["Manual Widgets", MANUAL], [manualRoot, MANUAL], ["ManualWidgetsRoot", MANUAL],
      ["MANUALWIDGETSROOT", MANUAL], ["Catalog Widgets", CATALOG], ["CatalogRepo", CATALOG], [path.join(root, "CatalogRepo"), CATALOG],
      ["Retained Widgets", FILE], ["legacy_board", "legacy-board"], ["remote-widgets", REMOTE], [CATALOG.slice(0, 12), CATALOG]] as const) {
      expect(resolveNamedProject(spelling, directory), spelling).toBe(OWN);
      expect(directory.sources(spelling), spelling).toContain(source);
    }
    // No vocabulary is indexed without the keys behind it: whatever a spelling
    // selects is reachable from the sources it reports.
    for (const index of [directory.names, directory.identities, directory.encodedDirectories]) {
      for (const [spelling, projects] of index) {
        const reached = new Set(directory.sources(spelling).map(directory.canonical));
        for (const project of projects) expect(reached.has(project), spelling).toBe(true);
      }
    }
    expect(directory.sources("   ")).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const seatsOf = (...projects: string[]) => () => projects.map(project => ({ project }));
const sharedName = (seated: readonly string[], names: readonly (readonly [string, string])[], roots: Record<string, string> = {}) =>
  namedProjectDirectory({ includeActiveSeats: false, authorizedSeats: seatsOf(...seated), lastCompletedCatalog: () => ({
    files: [], projectCatalog: names.map(([project, displayName]) => ({ project, displayName, projectRoot: roots[project], smt: 1, conversations: 1 })) }) });
const refusal = (run: () => string) => { try { run(); } catch (error) { return error as ProjectNameRefusal; } throw new Error("expected a refusal"); };

test("a name shared with an unseated project resolves to the one designated seat, in any spelling of the name", () => {
  // The unseated namesake spells its name with a separator, so the seat's name and
  // its own normalize to one spelling that only names them.
  const directory = sharedName([FIRST], [[FIRST, "orion-works"], [SECOND, "orion_works"]]);
  for (const spelling of ["orion-works", "orion_works", "ORION-WORKS"]) expect(resolveNamedProject(spelling, directory), spelling).toBe(FIRST);
  // The same result without a separator, and when the unseated one is listed first.
  const plain = sharedName([SECOND], [[FIRST, "Orion Works"], [SECOND, "Orion Works"]]);
  expect(resolveNamedProject("Orion Works", plain)).toBe(SECOND);
  expect(resolveNamedProject("orion works", plain, true)).toBe(SECOND);
});

test("an exact project key still selects its own project when another project is seated", () => {
  const directory = sharedName([FIRST], [[FIRST, "orion-works"], [SECOND, "orion_works"]]);
  expect(resolveNamedProject(SECOND, directory)).toBe(SECOND);
});

test("several seated namesakes and several unseated namesakes both stay ambiguous", () => {
  const both = sharedName([FIRST, SECOND], [[FIRST, "orion-works"], [SECOND, "orion_works"]]);
  expect(refusal(() => resolveNamedProject("orion-works", both)).details).toMatchObject({ code: "ambiguous_project", candidates: [FIRST, SECOND] });
  const none = sharedName([], [[FIRST, "orion-works"], [SECOND, "orion_works"]]);
  expect(refusal(() => resolveNamedProject("orion-works", none)).details).toMatchObject({ code: "ambiguous_project", candidates: [FIRST, SECOND] });
});

test("a project aliased to another resolves to the canonical target and cannot make its name ambiguous", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { projectAliasStore } = await import("./persistence");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "name-alias-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  try {
    projectAliasStore.mutate(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), current => ({
      next: { ...current, aliases: { ...current.aliases, [SECOND]: FIRST } }, result: undefined }));
    const directory = sharedName([FIRST], [[FIRST, "Orion Works"], [SECOND, "Orion Works"]]);
    expect(resolveNamedProject("Orion Works", directory)).toBe(FIRST);
    expect(resolveNamedProject(SECOND, directory)).toBe(FIRST);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an ambiguous refusal lists every candidate with its seat and folder", () => {
  const directory = sharedName([FIRST, SECOND], [[FIRST, "Orion Works"], [SECOND, "Orion Works"]],
    { [FIRST]: "/work/OrionApp", [SECOND]: "/work/OrionDocs" });
  const error = refusal(() => resolveNamedProject("Orion Works", directory));
  expect(error.details.candidateNames).toEqual([
    { project: FIRST, name: "Orion Works", seat: true, folder: "OrionApp" },
    { project: SECOND, name: "Orion Works", seat: true, folder: "OrionDocs" }]);
  expect(error.message).toContain("Orion Works (repo-12345678) [seat, folder OrionApp]");
  expect(error.message).toContain("[seat, folder OrionDocs]");
  const unseated = refusal(() => resolveNamedProject("Orion Works", sharedName([], [[FIRST, "Orion Works"], [SECOND, "Orion Works"]])));
  expect(unseated.message).toContain("[no seat]");
});
