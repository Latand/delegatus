import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { NextRequest } from "next/server";
import type { Member } from "./contract";
import { TeamStore, resetTeamStoreForTests, teamStore, teamStoreFile } from "./store";
import { createWorkspace, placeProject } from "./workspaces";
import { parseWorkspaceDefaults, workspaceDefaultsForProject } from "./workspaceDefaultsRead";
import { setWorkspaceDefaults } from "./workspaceDefaults";
import { accountProjectBindings, allowedAccountIdsForProject, bindAccountToProject, chooseProjectAccounts } from "@/lib/accounts/projectBindings";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import { effectiveReportTelegram, setReportTelegram } from "@/lib/projects/settings";
import { mintSession } from "./sessions";
import { GET, PUT } from "@/app/api/team/workspaces/[id]/defaults/route";
import { PUT as projectSettingsPUT } from "@/app/api/projects/settings/route";

import { telegramBotService } from "@/lib/telegram/bot/service";
let chatsSpy: ReturnType<typeof spyOn<ReturnType<typeof telegramBotService>, "listChats">>;
const chats = [
  { chat: "reports-alpha", alias: "reports-alpha", chatId: "-1000000000101", username: "alpha_reports", postAllowed: true, isForum: true },
  { chat: "reports-beta", alias: "reports-beta", chatId: "-1000000000202", username: "beta_reports", postAllowed: true, isForum: false },
  { chat: "installation", alias: "installation", chatId: "-1000000000303", postAllowed: true, isForum: false },
  { chat: "owner-private", alias: "owner-private", chatId: "7000000101", postAllowed: true, isForum: false },
  { chat: "blocked", alias: "blocked", chatId: "-1000000000404", postAllowed: false, isForum: false },
  { chat: "7000000202", alias: null, chatId: "7000000202", type: "private", username: "person_a", postAllowed: true, isForum: false },
  { chat: "directives-beta", alias: "directives-beta", chatId: "-1000000000505", username: "beta_team", postAllowed: true, isForum: false },
];
const W1 = `w_${"1".repeat(32)}`, W2 = `w_${"2".repeat(32)}`, AT = "2026-10-20T09:00:00.000Z";
let root: string, store: TeamStore, owner: Member, manager: Member, member: Member;
const previous = process.env.LLV_STATE_DIR;
function person(id: string, role: Member["role"]): Member {
  const row: Member = { id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
  store.insertMember(row); return row;
}
const defaults = { accounts: { claude: ["account-a"], codex: ["account-b"] }, reportChat: { chat: "reports-alpha", name: "Alpha", topicId: 5 }, directiveChats: ["directives-alpha"] };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-defaults-"));
  process.env.LLV_STATE_DIR = root; resetTeamStoreForTests(); store = teamStore();
  chatsSpy = spyOn(telegramBotService(), "listChats").mockReturnValue({ chats } as never);
  owner = person("m_owner", "owner"); manager = person("m_manager", "member"); member = person("m_member", "member");
  createWorkspace(store, owner, { id: W1, name: "Alpha", projects: ["project-alpha"] });
  createWorkspace(store, owner, { id: W2, name: "Beta", projects: ["project-beta"] });
  store.putWorkspaceMember(W1, manager.id, "manager", owner.id, AT);
  store.putWorkspaceMember(W1, member.id, "member", owner.id, AT);
});
afterEach(() => {
  chatsSpy.mockRestore();
  resetTeamStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test("workspace defaults survive reopening and feed the real automatic launch selector", async () => {
  await setWorkspaceDefaults(store, owner, W1, defaults);
  const reader = new TeamStore(teamStoreFile());
  expect(parseWorkspaceDefaults(reader.workspaceDefaults(W1))).toEqual(defaults); reader.close();
  expect(allowedAccountIdsForProject("project-alpha", "codex")).toEqual(["account-b"]);
  expect(selectProjectAccount({ project: "project-alpha", engine: "codex", accounts: [{ id: "account-a", authPresent: true }, { id: "account-b", authPresent: true }],
    observations: [], bindings: [], preferredId: "account-a", unbound: "engine-default" })).toMatchObject({ kind: "available", accountId: "account-b" });
  expect(allowedAccountIdsForProject("project-beta", "codex")).toBeNull();
  expect(effectiveReportTelegram("project-alpha")).toEqual({ ...defaults.reportChat, source: "chosen" });
});

test("project bindings narrow workspace pools; report choices and placements resolve live", async () => {
  await setWorkspaceDefaults(store, owner, W1, defaults);
  expect(bindAccountToProject("codex", "account-explicit", "project-alpha").ok).toBe(true);
  setReportTelegram("project-alpha", null, "operator");
  expect(allowedAccountIdsForProject("project-alpha", "codex")).toEqual([]);
  expect(selectProjectAccount({ project: "project-alpha", engine: "codex", accounts: [{ id: "account-explicit", authPresent: true }],
    observations: [], bindings: [{ engine: "codex", accountId: "account-explicit", project: "project-alpha", createdAt: AT }], unbound: "engine-default" }).kind).toBe("unavailable");
  expect(bindAccountToProject("codex", "account-b", "project-alpha").ok).toBe(true);
  expect(allowedAccountIdsForProject("project-alpha", "codex")).toEqual(["account-b"]);
  expect(effectiveReportTelegram("project-alpha")).toBeNull();
  placeProject(store, owner, "project-new", W1);
  expect(allowedAccountIdsForProject("project-new", "codex")).toEqual(["account-b"]);
  await setWorkspaceDefaults(store, manager, W1, { ...defaults, accounts: { claude: [], codex: ["account-c"] } });
  expect(allowedAccountIdsForProject("project-new", "codex")).toEqual(["account-c"]);
  expect(allowedAccountIdsForProject("project-alpha", "codex")).toEqual([]);
  placeProject(store, owner, "project-new", W2);
  expect(workspaceDefaultsForProject("project-new")?.accounts.codex).toEqual([]);
});

test("the defaults endpoint admits the owner and that workspace's manager, and refuses members and foreign managers", async () => {
  for (const [actor, id, expected] of [[owner, W2, 200], [manager, W1, 200], [manager, W2, 403], [member, W1, 403]] as const) {
    const cookie = mintSession(store, actor.id, "claim", { surface: "desktop", browser: "chrome" }).value;
    const request = (method: string) => new NextRequest(`http://localhost/api/team/workspaces/${id}/defaults`, { method, headers: { host: "localhost", cookie: `llv_member=${cookie}`, "content-type": "application/json" }, ...(method === "PUT" ? { body: JSON.stringify({ ...defaults, reportChat: { chat: id === W2 ? "reports-beta" : "reports-alpha", name: "Reports" } }) } : {}) });
    expect((await PUT(request("PUT"), { params: Promise.resolve({ id }) })).status).toBe(expected);
    expect((await GET(request("GET"), { params: Promise.resolve({ id }) })).status).toBe(expected);
  }
});

test("malformed durable defaults refuse rather than opening the account pool", async () => {
  store.putWorkspaceDefaults(W1, { accounts: { codex: "account-a" } });
  expect(() => allowedAccountIdsForProject("project-alpha", "codex")).toThrow();
  for (const input of [{ accounts: "all" }, { accounts: { codex: [""] } }, { reportChat: { chat: "reports", name: "Alpha", topicId: -1 } }, { directiveChats: "all" }])
    await expect(setWorkspaceDefaults(store, owner, W1, input)).rejects.toThrow();
});

test("managers cannot select a foreign or installation destination through an alias, id or username", async () => {
  await setWorkspaceDefaults(store, owner, W2, { reportChat: { chat: "reports-beta", name: "Beta" } });
  setReportTelegram("unassigned-project", { chat: "installation", name: "Installation" }, "operator");
  for (const chat of ["reports-beta", "-1000000000202", "@BETA_REPORTS", "installation", "-1000000000303"]) {
    await expect(setWorkspaceDefaults(store, manager, W1, { reportChat: { chat, name: "Alpha" } })).rejects.toThrow("belongs to another workspace or the installation");
  }
  for (const actor of [owner, manager]) {
    /* The last two name one private chat, open to agents but never set up by the operator. */
    for (const chat of ["unknown-chat", "blocked", "7000000202", "@person_a"]) {
      await expect(setWorkspaceDefaults(store, actor, W1, { reportChat: { chat, name: "Reports" } })).rejects.toThrow("known chat");
    }
  }
  expect((await setWorkspaceDefaults(store, owner, W1, { reportChat: { chat: "@BETA_REPORTS", name: "Shared", topicId: 3 } })).reportChat)
    .toEqual({ chat: "reports-beta", name: "Shared" });
  expect((await setWorkspaceDefaults(store, manager, W1, defaults)).reportChat).toEqual(defaults.reportChat);
});

test("the defaults endpoint refuses a manager's foreign and unknown report chats without changing defaults", async () => {
  await setWorkspaceDefaults(store, owner, W2, { reportChat: { chat: "reports-beta", name: "Beta" } });
  for (const [chat, status] of [["reports-beta", 403], ["unknown-chat", 409]] as const) {
    const cookie = mintSession(store, manager.id, "claim", { surface: "desktop", browser: "chrome" }).value;
    const response = await PUT(new NextRequest(`http://localhost/api/team/workspaces/${W1}/defaults`, {
      method: "PUT", headers: { host: "localhost", cookie: `llv_member=${cookie}`, "content-type": "application/json" },
      body: JSON.stringify({ reportChat: { chat, name: "Alpha" } }),
    }), { params: Promise.resolve({ id: W1 }) });
    expect(response.status).toBe(status);
    expect(workspaceDefaultsForProject("project-alpha")?.reportChat).toBeNull();
  }
});

test("other workspaces' directive chats reserve every alias for managers while the owner may share them", async () => {
  await setWorkspaceDefaults(store, owner, W2, { reportChat: { chat: "reports-beta", name: "Beta" }, directiveChats: ["DIRECTIVES-BETA"] });
  for (const chat of ["directives-beta", "DIRECTIVES-BETA", "-1000000000505", "@beta_team"]) {
    try {
      await setWorkspaceDefaults(store, manager, W1, { reportChat: { chat, name: "Alpha" } });
      throw new Error("expected chat_reserved");
    } catch (error) { expect(error).toMatchObject({ code: "chat_reserved", status: 403 }); }
    expect(workspaceDefaultsForProject("project-alpha")?.reportChat).toBeNull();
    expect((await setWorkspaceDefaults(store, owner, W1, { reportChat: { chat, name: "Shared" } })).reportChat?.chat).toBe("directives-beta");
    await setWorkspaceDefaults(store, owner, W1, {});
  }
});


test("a manager removed while the bot catalog loads cannot change the destination", async () => {
  const pending = setWorkspaceDefaults(store, manager, W1, defaults);
  store.removeWorkspaceMember(W1, manager.id);
  await expect(pending).rejects.toThrow("workspace access denied");
  expect(workspaceDefaultsForProject("project-alpha")?.reportChat).toBeNull();
});

test("the owner's linked private chat remains reserved for the installation", async () => {
  store.updateMember({ ...owner, telegram: { userId: "7000000101", username: null, firstName: null, linkedAt: AT } });
  await expect(setWorkspaceDefaults(store, manager, W1, { reportChat: { chat: "owner-private", name: "Alpha" } }))
    .rejects.toThrow("belongs to another workspace or the installation");
  expect((await setWorkspaceDefaults(store, owner, W1, { reportChat: { chat: "owner-private", name: "Owner" } })).reportChat?.chat).toBe("owner-private");
});


function projectReportRequest(actor: Member, reportTelegram: unknown) {
  const cookie = mintSession(store, actor.id, "claim", { surface: "desktop", browser: "chrome" }).value;
  return new NextRequest("http://localhost/api/projects/settings", { method: "PUT",
    headers: { host: "localhost", "content-type": "application/json", cookie: `llv_member=${cookie}` },
    body: JSON.stringify({ project: "project-alpha", reportTelegram }),
  });
}

test("project report overrides cannot bypass workspace chat reservations, and owner choices still work", async () => {
  await setWorkspaceDefaults(store, owner, W2, { reportChat: { chat: "reports-beta", name: "Beta" }, directiveChats: ["DIRECTIVES-BETA"] });
  setReportTelegram("unassigned-project", { chat: "installation", name: "Installation" }, "operator");
  store.updateMember({ ...owner, telegram: { userId: "7000000101", username: null, firstName: null, linkedAt: AT } });
  for (const [chat, canonical] of [["directives-beta", "directives-beta"], ["DIRECTIVES-BETA", "directives-beta"],
    ["-1000000000505", "directives-beta"], ["@beta_team", "directives-beta"], ["reports-beta", "reports-beta"],
    ["installation", "installation"], ["owner-private", "owner-private"]] as const) {
    setReportTelegram("project-alpha", null, "operator");
    const denied = await projectSettingsPUT(projectReportRequest(manager, { chat, name: "Alpha" }));
    expect(denied.status).toBe(403); expect(await denied.json()).toMatchObject({ code: "chat_reserved" });
    expect(effectiveReportTelegram("project-alpha")).toBeNull();
    expect((await projectSettingsPUT(projectReportRequest(owner, { chat, name: "Shared" }))).status).toBe(200);
    expect(effectiveReportTelegram("project-alpha")?.chat).toBe(canonical);
  }
  expect((await projectSettingsPUT(projectReportRequest(manager, { chat: "reports-alpha", name: "Alpha" }))).status).toBe(200);
  expect(effectiveReportTelegram("project-alpha")?.chat).toBe("reports-alpha");
  expect((await projectSettingsPUT(projectReportRequest(manager, null))).status).toBe(200);
  expect(effectiveReportTelegram("project-alpha")).toBeNull();
});

for (const unavailable of [false, true]) test(`a project report choice rechecks manager authority after Telegram verification; store unavailable=${unavailable}`, async () => {
  const add = spyOn(telegramBotService(), "addChat").mockImplementation(async () => {
    if (unavailable) {
      resetTeamStoreForTests();
      fs.renameSync(teamStoreFile(), path.join(root, "saved-team.sqlite"));
    } else store.removeWorkspaceMember(W1, manager.id);
    return { chatId: "-1000000000101", status: { chats } } as never;
  });
  try {
    const response = await projectSettingsPUT(projectReportRequest(manager, { link: "https://t.me/alpha_reports", name: "Alpha" }));
    expect(response.status).toBe(unavailable ? 503 : 403); expect(add).toHaveBeenCalledTimes(1);
    expect(effectiveReportTelegram("project-alpha")).toBeNull();
  } finally { add.mockRestore(); }
});

test("a project's choice made before its workspace's list was set or changed writes nothing", async () => {
  const accounts = ["account-a", "account-b", "account-c"];
  const choose = (chosen: string[] | null, workspace: string[] | null) =>
    chooseProjectAccounts("claude", chosen, { accountIds: null, workspace, accounts }, "project-alpha", accounts);
  await setWorkspaceDefaults(store, owner, W1, { ...defaults, accounts: { claude: ["account-a", "account-c"], codex: [] } });
  expect(choose(["account-a", "account-b"], null)).toMatchObject({ ok: false, code: "CHANGED", bindings: [] });
  expect(allowedAccountIdsForProject("project-alpha", "claude")).toEqual(["account-a", "account-c"]);
  /* Still inheriting: an account the workspace adds later reaches the project. */
  await setWorkspaceDefaults(store, owner, W1, { ...defaults, accounts: { claude: accounts, codex: [] } });
  expect(allowedAccountIdsForProject("project-alpha", "claude")).toEqual(accounts);
  expect(choose(["account-a"], ["account-a", "account-c"])).toMatchObject({ ok: false, code: "CHANGED" });
  expect(accountProjectBindings()).toEqual([]);
  expect(choose(["account-a"], accounts)).toMatchObject({ ok: true, changed: true });
  expect(allowedAccountIdsForProject("project-alpha", "claude")).toEqual(["account-a"]);
});
