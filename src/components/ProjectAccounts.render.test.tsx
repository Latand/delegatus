import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ProjectAccountsStrip } from "./ProjectAccounts";
import { createProjectAccountsStore, EMPTY_PROJECT_ACCOUNTS, type ProjectAccountsSnapshot } from "./projectAccountsStore";
import type { ProjectAccountsEngineView } from "./projectAccountsView";

const ATLAS = "project-atlas";
const store = createProjectAccountsStore(ATLAS);

function engine(over: Partial<ProjectAccountsEngineView> = {}): ProjectAccountsEngineView {
  return { engine: "claude", nextChosenAccountId: null, launchable: true, restricted: true, allowed: [{ accountId: "acct-reserved", label: "Reserved" }],
    carrying: [], idle: true, accounts: [], bound: ["acct-reserved"], workspace: null, named: [], unfit: [], ...over };
}
const read = (...engines: ProjectAccountsEngineView[]): ProjectAccountsSnapshot => ({ ...EMPTY_PROJECT_ACCOUNTS, view: { project: ATLAS, engines } });
const render = (snapshot: ProjectAccountsSnapshot) => renderToStaticMarkup(<ProjectAccountsStrip store={store} snapshot={snapshot} />);
const switches = (html: string) => [...html.matchAll(/data-account-switch-engine="(\w+)"/g)].map((match) => match[1]);

test("a project's accounts are one collapsed switch per engine, with no account named beside it", () => {
  const html = render(read(engine({ carrying: [{ accountId: "account-harbor", label: "Harbor light" }] }), engine({ engine: "codex", restricted: false, bound: null })));
  expect(html).toContain(`data-project-accounts="${ATLAS}"`);
  expect(switches(html)).toEqual(["claude", "codex"]);
  expect(html.match(/aria-haspopup="dialog"/g)?.length).toBe(2);
  expect(html).not.toContain("Reserved");
  expect(html).not.toContain("Harbor light");
});

test("an idle project nobody restricted still has its way in", () => {
  expect(switches(render(read(engine({ restricted: false, bound: null }))))).toEqual(["claude"]);
});

test("an engine with no accounts at all has no switch, and neither does a view not read yet", () => {
  expect(render(read(engine({ restricted: false, bound: null, allowed: [] })))).toBe("");
  expect(render(EMPTY_PROJECT_ACCOUNTS)).toBe("");
});

test("a failed read keeps both switches, so the panel can say so; a hidden view offers none", () => {
  expect(switches(render({ ...EMPTY_PROJECT_ACCOUNTS, failed: true }))).toEqual(["claude", "codex"]);
  expect(render({ ...read(engine()), hidden: true })).toBe("");
});
