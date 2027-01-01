import fs from "node:fs";
import path from "node:path";
import { createPublicKey } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { checkEnvironment } from "../../../scripts/gate-cache";
import { createGateSandbox, isolatedEnvironment } from "../../../scripts/local-gate";
const original = { ...process.env };
const root = createGateSandbox();
Object.assign(process.env, isolatedEnvironment(root, checkEnvironment(original)));
delete process.env.LLV_SPAWN_CAPABILITY;
const { AppConnectService, APP_CONNECT_WINDOW_MS, APP_CONNECT_MAX_CHECKS, AppConnectError, appConnectHelperRefusal, appConnectOwnRepository, appConnectSeatNotice, isAppConnectError, closeAppConnectForm, setAppConnectServiceForTests, startAppConnectPoller } = await import("./appConnect");
const { AppConnectStore } = await import("./appConnectStore");
const { prototypePublicationId, publishPrototype } = await import("@/lib/prototypeReview/store");
const { findSeatRound, mutateSeatRound } = await import("@/lib/prototypeReview/seatRounds");
const { declareForgeAppRepository, forgeAppRepositories, agentForgeDir } = await import("@/lib/git/agentForgeCredentials");
const { recordProjectRemote } = await import("@/lib/projects/aliases");
const { projectIdentityFromRemote } = await import("@/lib/projects/identity");
const { renderPrototypeTelegram, renderPrototypeTelegramSummary } = await import("@/lib/prototypeReview/telegramPost");
const { prototypePublishSchema } = await import("@/lib/prototypeReview/input");
const { APP_CONNECT_QUESTION, appConnectForm } = await import("./appConnectForm");
const { copiedAppConnectionModule, fakeAppConnection, CONNECT_SOURCE, CONNECT_TARGET, CONNECT_NOW } = await import("./appConnect.fixture");
const { FORGE_APP_PERMISSIONS, FORGE_APP_ISSUE_PERMISSIONS, FORGE_AUDIT_ENV, FORGE_REPOSITORIES_ENV, mintInstallationToken, revokeInstallationToken, connectRepository } = await import("../../../bin/forge-app-token.mjs");
import type { AppConnectPorts } from "./appConnect";
import type { AppConnectRow, AppPermissions } from "./appConnectTypes";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";

afterAll(() => { for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]; Object.assign(process.env, original); fs.rmSync(root, { recursive: true, force: true }); });
beforeEach(() => Object.assign(process.env, isolatedEnvironment(fs.mkdtempSync(path.join(root, "case-")), checkEnvironment(original))));

function fixture(own = true) {
  const fake = fakeAppConnection();
  let now = CONNECT_NOW, allowed = true, traffic = true, requests = 0;
  const declaration = path.join(process.env.LLV_STATE_DIR!, "forge-app-repositories.json");
  fs.writeFileSync(declaration, JSON.stringify([CONNECT_SOURCE]));
  const initialItem = fake.items.get(CONNECT_SOURCE);
  const forms: PrototypeReviewRound[] = [], telegram: unknown[] = [], notifications: Array<{ state: string; requestId: string }> = [];
  const store = new AppConnectStore();
  const ports: AppConnectPorts = {
    now: () => now, requestId: () => (++requests).toString(16).padStart(32, "0"), ownsTraffic: () => traffic, discover: async (repository, options) => {
      try { return await fake.discover(repository, options); }
      catch (error) {
        const message = error instanceof Error ? error.message : "";
        const missing = /^missing_permissions: ([a-z_, ]+)$/.exec(message);
        if (missing) throw new AppConnectError("missing_permissions", 503, undefined, missing[1]!.split(",").map(key => key.trim()).join(", "));
        throw new AppConnectError(/^[a-z_]+$/.test(message) ? message : "verification_failed", 503);
      }
    }, repository: async repository => ({ repository, id: 6 }), own: () => own,
    publish: async (input, row, beforeWrite) => { const round = await publishPrototype(input, null, { conversationId: row.conversationId }, row.project, undefined, beforeWrite); forms.push(round); return round; },
    telegram: async round => { telegram.push(renderPrototypeTelegram(round, [])); }, round: findSeatRound,
    close: row => closeAppConnectForm(row, now),
    declare: (repository, beforeWrite) => declareForgeAppRepository(repository, declaration, beforeWrite),
    notify: async row => { notifications.push({ state: row.state, requestId: row.requestId }); return true; },
  };
  const caller = { conversationId: "conversation_connect_seat", project: "fixture-project", authorize: () => { if (!allowed) throw new AppConnectError("not_permitted", 403); } };
  let service = new AppConnectService(store, ports), sequence = 0;
  const ask = (permissions: AppPermissions = { ...FORGE_APP_PERMISSIONS }, clientRequestId = `connect-${++sequence}`) => service.request({ clientRequestId, repository: CONNECT_TARGET, permissions }, caller);
  return { fake, forms, telegram, notifications, store, ports, caller, ask, service: () => service,
    restart: () => { service = new AppConnectService(new AppConnectStore(), ports); },
    tick: () => service.tick(),
    advance: (ms = 30_000) => { now += ms; },
    setAllowed: (value: boolean) => { allowed = value; }, setTraffic: (value: boolean) => { traffic = value; },
    declarations: () => forgeAppRepositories(declaration), initialItem,
    decide(kind: "operator" | "member" | "agent" = "operator", option = 0, extra: Record<string, unknown> = {}) {
      const row = store.request(CONNECT_TARGET)!;
      mutateSeatRound(row.reviewId!, round => { round.decision = { chosen: [], comment: "", at: new Date(now).toISOString(),
        decidedBy: kind === "agent" ? { kind, conversationId: caller.conversationId } : kind === "member" ? { kind, memberId: "fixture-member" } : { kind },
        answers: [{ questionId: APP_CONNECT_QUESTION, options: [option] }],
        delivery: { state: "sent", clientMessageId: "fixture-decision", conversationId: caller.conversationId, text: "" }, ...extra }; });
    },
  };
}

test("typed refusals survive separate module instances sharing the controller", async () => {
  const other = await copiedAppConnectionModule(path.join(process.env.HOME!, "app-connect-copy.ts"));
  expect(other.AppConnectError).not.toBe(AppConnectError);
  expect(isAppConnectError(new other.AppConnectError("github_unreachable", 503))).toBe(true);
  expect(isAppConnectError(Object.assign(new Error("fixture"), { code: "github_unreachable", status: 503 }))).toBe(false);
});

test("the helper refusal parser preserves only requested permission keys", () => {
  expect(appConnectHelperRefusal("Delegatus: missing_permissions: issues\n", { issues: "write" })).toMatchObject({
    code: "missing_permissions", reason: "issues",
  });
  expect(appConnectHelperRefusal("Delegatus: missing_permissions: issues, stranger\n", { issues: "write" })).toMatchObject({
    code: "verification_failed", reason: undefined,
  });
  expect(appConnectHelperRefusal("Delegatus: missing_permissions: issues\nprovider detail", { issues: "write" })).toMatchObject({
    code: "verification_failed", reason: undefined,
  });
});

test.each([
  ["credential_backend_unavailable", "secret-tool"],
  ["credential_store_locked", "Unlock"],
  ["app_not_registered", "app-register"],
])("helper %s has its own actionable recovery", (code, recovery) => {
  const error = appConnectHelperRefusal(`Delegatus: ${code}\n`, {});
  expect(error.code).toBe(code!);
  expect(error.message).toContain(recovery!);
  expect(error.message).not.toBe(code!);
});

test("the real helper refuses a confirmed store when the canonical slug resolves to another repository id", async () => {
  const f = fixture();
  f.fake.set({ installed: true, covered: true });
  await expect(f.fake.discover(CONNECT_TARGET, {
    permissions: { ...FORGE_APP_PERMISSIONS }, context: (await f.fake.discover(CONNECT_TARGET, { permissions: { ...FORGE_APP_PERMISSIONS } })).context,
    store: f.fake.targetInstallation, expectedRepositoryId: 7,
  })).rejects.toThrow("repository_identity_changed");
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
});

test("a private repository replaced after the service lookup cannot store credentials, including after restart", async () => {
  const f = fixture();
  const first = await f.ask();
  f.fake.set({ installed: true, covered: true, repositoryId: 8 });
  f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)).toMatchObject({ requestId: first.requestId, lastError: "repository_identity_changed" });
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false); expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  expect(f.fake.calls.some(call => call.method === "DELETE" && call.target === "installation/token")).toBe(true);
  f.restart(); f.advance(); await f.tick();
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
  f.fake.set({ repositoryId: 6 }); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)).toMatchObject({ state: "connected", requestId: first.requestId, reviewId: first.reviewId });
  expect(f.forms).toHaveLength(1);
});

test("the store imports under Node and reads an absent collection without loading Bun SQLite", async () => {
  const directory = path.join(process.env.HOME!, "node-store"), filename = path.join(directory, "state.sqlite");
  const built = await Bun.build({ entrypoints: [fileURLToPath(new URL("./appConnectStore.ts", import.meta.url))],
    outdir: directory, target: "node", format: "esm", naming: "store.mjs", external: ["bun:sqlite"] });
  expect(built.success).toBe(true);
  const entry = built.outputs.find(output => output.kind === "entry-point")!;
  const child = Bun.spawn(["node", "--input-type=module", "-e", `
    import fs from 'node:fs';
    const { AppConnectStore } = await import(${JSON.stringify(pathToFileURL(entry.path).href)});
    const store = new AppConnectStore(${JSON.stringify(filename)});
    console.log(JSON.stringify({ page: store.page(), exists: fs.existsSync(${JSON.stringify(filename)}) }));
  `], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual({ page: { rows: [], cursor: -1 }, exists: false });
});

test.each([403, 404])("a private repository on a different installation connects with JWT metadata refused by HTTP %s", async jwtMetadataStatus => {
  const f = fixture();
  f.fake.set({ jwtMetadataStatus });
  const first = await f.ask();
  expect(first.state).toBe("awaiting_click");
  expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  // GitHub does not allow App JWTs to read private repository metadata.
  const jwt = (await import("../../../bin/forge-app-token.mjs")).appJwt(JSON.parse(f.initialItem!), Math.floor(CONNECT_NOW / 1000));
  expect((await f.fake.ports.request("GET", `repos/${CONNECT_TARGET}`, { token: jwt })).status).toBe(jwtMetadataStatus);
  const link = new URL(f.forms[0]!.questions![0]!.links![0]!.href);
  expect(link.searchParams.has("suggested_target_id")).toBe(true);
  expect(link.searchParams.getAll("repository_ids[]")).toHaveLength(1);
  expect(await f.ask(undefined, "connect-1")).toEqual(first);
  f.fake.set({ installed: true, covered: true });
  f.restart();
  f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  expect(f.fake.items.get(CONNECT_SOURCE)).toBe(f.initialItem);
  expect(JSON.parse(f.fake.items.get(CONNECT_TARGET)!).installation_id).toBe(f.fake.targetInstallation);
  expect(f.declarations()).toEqual([CONNECT_SOURCE, CONNECT_TARGET]);
  for (const repository of [CONNECT_SOURCE, CONNECT_TARGET]) {
    const issued = await mintInstallationToken(repository, f.fake.ports);
    await revokeInstallationToken(issued, f.fake.ports);
  }
  const before = f.fake.calls.filter(call => call.method !== "GET").length;
  expect((await f.ask()).state).toBe("connected");
  expect(f.fake.calls.filter(call => call.method !== "GET")).toHaveLength(before + 4);
  expect(JSON.parse(f.fake.items.get(CONNECT_TARGET)!).installation_id).toBe(f.fake.targetInstallation);
  expect(f.forms).toHaveLength(1);
  expect(f.notifications.filter(n => n.state === "connected")).toHaveLength(1);
  expect(JSON.stringify([first, f.forms, f.telegram, f.notifications, f.fake.audit])).not.toContain(f.fake.pem);
});

test("old and canonical repository names coalesce into one durable request and publication", async () => {
  const f = fixture(), oldName = "former-owner/former-repository";
  let renamed = false;
  f.ports.repository = async () => ({ repository: renamed ? CONNECT_TARGET : oldName, id: 6 });
  const discover = f.ports.discover;
  f.ports.discover = (repository, options) => discover(repository === oldName && !renamed ? CONNECT_TARGET : repository, options);
  const ask = (repository: string, clientRequestId: string) => f.service().request({
    clientRequestId, repository, permissions: { ...FORGE_APP_PERMISSIONS },
  }, f.caller);
  const first = await ask(oldName, "alias-1");
  expect(f.store.request(oldName)?.repositoryId).toBe(6);
  renamed = true;
  f.restart();
  const second = await ask(CONNECT_TARGET, "canonical-2");
  expect(second.requestId).toBe(first.requestId);
  expect(f.store.request(oldName)?.repository).toBe(CONNECT_TARGET);
  expect(f.forms).toHaveLength(1);
  expect(f.telegram).toHaveLength(1);
});

test("a restarted rename retry proves, stores and declares only the current name for the same repository id", async () => {
  const f = fixture(false), oldName = "former-owner/former-repository";
  let renamed = false;
  f.ports.repository = async () => ({ repository: renamed ? CONNECT_TARGET : oldName, id: 6 });
  const observed: Array<{ repository: string; expectedRepositoryId?: number; store?: number }> = [];
  const discover = f.ports.discover;
  f.ports.discover = async (repository, options) => {
    observed.push({ repository, expectedRepositoryId: options.expectedRepositoryId, store: options.store });
    // The former name becomes a different repository after the rename. Model
    // its unrelated installation as uncovered; only the canonical name maps
    // to the original repository identity in the fake GitHub.
    return discover(repository === oldName && !renamed ? CONNECT_TARGET : repository, options);
  };
  const ask = (repository: string, clientRequestId: string) => f.service().request({
    clientRequestId, repository, permissions: { ...FORGE_APP_PERMISSIONS },
  }, f.caller);
  await ask(oldName, "rename-before");
  expect(f.store.request(oldName)?.repositoryId).toBe(6);
  renamed = true;
  f.fake.set({ installed: true, covered: true });
  f.restart();
  const resumed = await ask(CONNECT_TARGET, "rename-after");
  expect(resumed.state).toBe("awaiting_answer");
  expect(f.store.request(oldName)?.repository).toBe(CONNECT_TARGET);
  expect(f.forms).toHaveLength(1);
  mutateSeatRound(resumed.reviewId!, round => { round.decision = { chosen: [], comment: "", at: new Date(CONNECT_NOW).toISOString(),
    decidedBy: { kind: "operator" }, answers: [{ questionId: APP_CONNECT_QUESTION, options: [0] }],
    delivery: { state: "sent", clientMessageId: "rename-confirmation", conversationId: f.caller.conversationId, text: "" } }; });
  const connected = await ask(CONNECT_TARGET, "rename-confirmed");
  expect(connected.state).toBe("connected");
  expect(f.declarations()).toEqual([CONNECT_SOURCE, CONNECT_TARGET]);
  expect(f.fake.items.has(oldName)).toBe(false);
  expect(JSON.parse(f.fake.items.get(CONNECT_TARGET)!).installation_id).toBe(f.fake.targetInstallation);
  expect(observed.filter(call => call.store !== undefined)).toEqual([{
    repository: CONNECT_TARGET, expectedRepositoryId: 6, store: f.fake.targetInstallation,
  }]);
  expect(observed.slice(1).every(call => call.repository === CONNECT_TARGET && call.expectedRepositoryId === 6)).toBe(true);
  expect(await ask(CONNECT_TARGET, "rename-status")).toMatchObject({ state: "connected", requestId: resumed.requestId, reviewId: resumed.reviewId });
  // Once notified, the connected request is no longer in the active index.
  expect(f.store.page().rows).toEqual([]);
  f.store.close(); f.restart();
  const status = await ask(CONNECT_TARGET, "rename-status-after-restart");
  expect(status).toMatchObject({ state: "connected", requestId: resumed.requestId, reviewId: resumed.reviewId });
  expect(f.forms).toHaveLength(1); expect(f.telegram).toHaveLength(1);
  const child = Bun.spawn([process.execPath, "-e", `
    import {AppConnectService} from ${JSON.stringify(new URL("./appConnect.ts", import.meta.url).href)};
    import {AppConnectStore} from ${JSON.stringify(new URL("./appConnectStore.ts", import.meta.url).href)};
    import {fakeAppConnection} from ${JSON.stringify(new URL("./appConnect.fixture.ts", import.meta.url).href)};
    const fake=fakeAppConnection(); fake.set({installed:true,covered:true});
    const store=new AppConnectStore(); const service=new AppConnectService(store,{
      now:()=>${CONNECT_NOW},ownsTraffic:()=>true,discover:fake.discover,repository:async repository=>({repository,id:6}),
      requestId:()=>{throw Error('duplicate request');},own:()=>false,publish:async()=>{throw Error('duplicate form');},
      close:()=>{},declare:async()=>false,notify:async()=>true,round:()=>undefined,telegram:async()=>{},
    });
    const answer=await service.request({clientRequestId:'rename-process-restart',repository:${JSON.stringify(CONNECT_TARGET)}},
      {conversationId:'conversation_restart',project:'fixture-project',authorize:()=>{}});
    console.log(JSON.stringify(answer)); store.close();
  `], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
  expect(JSON.parse(stdout)).toMatchObject({ state: "connected", requestId: resumed.requestId, reviewId: resumed.reviewId });
  const more = await f.service().request({ clientRequestId: "rename-more-permissions", repository: CONNECT_TARGET, permissions: { issues: "write" } }, f.caller);
  expect(more).toMatchObject({ state: "missing_permissions" });
  expect(more.requestId).not.toBe(resumed.requestId);
  const retry = await f.service().request({ clientRequestId: "rename-more-permissions-retry", repository: CONNECT_TARGET, permissions: { issues: "write" } }, f.caller);
  expect(retry).toMatchObject({ requestId: more.requestId, reviewId: more.reviewId, state: "missing_permissions" });
  expect(f.forms).toHaveLength(2);
  const nextName = "other-owner/renamed-repo";
  f.ports.repository = async () => ({ repository: nextName, id: 6 });
  f.ports.discover = (repository, options) => discover(repository === nextName ? CONNECT_TARGET : repository, options);
  f.restart();
  const renamedPending = await f.service().request({ clientRequestId: "rename-pending-permissions", repository: nextName, permissions: { issues: "write" } }, f.caller);
  expect(renamedPending).toMatchObject({ requestId: more.requestId, reviewId: more.reviewId, state: "missing_permissions" });
  expect(f.forms).toHaveLength(2);
});

test.each(["cancelled", "expired"])("rename recovery retains a %s request's refusal after restart", async state => {
  const f = fixture(false), oldName = "former-owner/former-repository";
  let renamed = false;
  f.ports.repository = async () => ({ repository: renamed ? CONNECT_TARGET : oldName, id: 6 });
  const discover = f.ports.discover;
  f.ports.discover = (repository, options) => discover(repository === oldName && !renamed ? CONNECT_TARGET : repository, options);
  const ask = (repository: string, clientRequestId: string) => f.service().request({ clientRequestId, repository }, f.caller);
  const first = await ask(oldName, "before-rename");
  renamed = true;
  await ask(CONNECT_TARGET, "after-rename");
  if (state === "cancelled") {
    mutateSeatRound(first.reviewId!, round => { round.decision = { chosen: [], comment: "", at: new Date(CONNECT_NOW).toISOString(),
      decidedBy: { kind: "operator" }, rejected: true, delivery: { state: "sent", clientMessageId: "cancel-renamed", conversationId: null, text: "" } }; });
    f.advance();
  }
  else f.advance(APP_CONNECT_WINDOW_MS);
  f.restart(); await f.tick();
  expect(f.store.request(oldName)?.state).toBe(state);
  f.fake.set({ installed: true, covered: true }); f.advance();
  f.restart(); await f.tick();
  expect(f.store.request(oldName)?.state).toBe(state);
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false); expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  const fresh = await ask(CONNECT_TARGET, "new-request-after-terminal");
  expect(fresh.state).toBe("awaiting_answer"); expect(fresh.requestId).not.toBe(first.requestId);
});

test.each(["awaiting_click", "connected"])("a changed repository ID refuses reuse of a %s request before storing", async state => {
  const f = fixture();
  await f.ask();
  f.fake.set({ installed: true, covered: true });
  if (state === "connected") { f.advance(); await f.tick(); }
  const before = new Map(f.fake.items), calls = f.fake.calls.length;
  f.ports.repository = async repository => ({ repository, id: 8 });
  f.restart();
  await expect(f.ask()).rejects.toMatchObject({ code: "repository_identity_changed" });
  expect(f.fake.items).toEqual(before); expect(f.fake.calls).toHaveLength(calls); expect(f.forms).toHaveLength(1);
});

test("saved own-repository identity follows a verified GitHub rename and rejects a different id", async () => {
  const identity = projectIdentityFromRemote(`https://github.com/${"former-owner/former-repository"}.git`, process.env.HOME!)!;
  recordProjectRemote(identity);
  const lookup = async (name: string) => name === "former-owner/former-repository"
    ? { status: "found" as const, id: 6, fullName: CONNECT_TARGET }
    : { status: "missing" as const };
  expect(await appConnectOwnRepository(identity.project, 6, lookup)).toBe(true);
  expect(await appConnectOwnRepository(identity.project, 7, lookup)).toBe(false);
  expect(await appConnectOwnRepository(identity.project, 6, async () => ({ status: "unreachable" }))).toBe(false);
});

test("a private App publishes two ordered links once; its owner needs only installation", async () => {
  const f = fixture(); f.fake.set({ privateApp: true });
  expect((await f.ask()).prerequisite).toBe("app_private");
  const links = f.forms[0]!.questions![0]!.links!;
  expect(links).toHaveLength(2);
  expect(new URL(links[0]!.href).pathname).toBe("/settings/apps/example-app");
  expect(new URL(links[1]!.href).pathname.endsWith("/installations/new/permissions")).toBe(true);
  f.fake.set({ privateApp: false, covered: true, installed: true });
  f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  expect(f.forms).toHaveLength(1);
  f.fake.set({ privateApp: true });
  const ownerDiscovery = await f.fake.discover(CONNECT_SOURCE, { permissions: { ...FORGE_APP_PERMISSIONS } });
  expect(ownerDiscovery.context.prerequisite).toBe("none");
});

test.each([false, true])("missing permission request distinguishes App registration and installation acceptance: app granted %s", async appGranted => {
  const f = fixture();
  f.fake.set({ covered: true, installed: true, registrationPermissions: appGranted ? { ...FORGE_APP_PERMISSIONS, issues: "write" } : { ...FORGE_APP_PERMISSIONS } });
  const asked = await f.ask({ ...FORGE_APP_ISSUE_PERMISSIONS });
  expect(asked.state).toBe("missing_permissions");
  expect(asked.missingPermissions).toEqual(["issues"]);
  expect(asked.missingAppPermissions).toEqual(appGranted ? [] : ["issues"]);
  const links = f.forms[0]!.questions![0]!.links!;
  expect(links).toHaveLength(appGranted ? 1 : 2);
  if (!appGranted) expect(links[0]!.href).toBe("https://github.com/settings/apps/example-app");
  expect(new URL(links.at(-1)!.href).pathname.startsWith("/settings/installations/")).toBe(true);
  // The verified grant transition itself confirms this eligible own-repository request.
  f.fake.set({ permissions: { ...FORGE_APP_PERMISSIONS, issues: "write" }, registrationPermissions: { ...FORGE_APP_PERMISSIONS, issues: "write" } });
  f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  expect(f.forms).toHaveLength(1);
  expect(f.fake.calls.filter(c => c.method === "POST").map(c => c.body)).toEqual(Array.from({ length: 2 }, () => ({ repositories: ["other-repo"], permissions: { ...FORGE_APP_ISSUE_PERMISSIONS } })));
});

test("a permission never granted expires naming the remaining keys across restart", async () => {
  const f = fixture(); f.fake.set({ covered: true, installed: true });
  await f.ask({ ...FORGE_APP_ISSUE_PERMISSIONS }); f.decide();
  f.advance(APP_CONNECT_WINDOW_MS); f.restart(); await f.tick();
  const row = f.store.request(CONNECT_TARGET)!;
  expect(row.state).toBe("expired"); expect(row.discovery.missingPermissions).toEqual(["issues"]);
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false); expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  expect(f.notifications.filter(n => n.state === "expired")).toHaveLength(1);
});

test("poll counters survive restart, enforce the cap and expire without an installation", async () => {
  const f = fixture(); await f.ask();
  f.advance(1); await f.ask(); f.restart();
  expect(f.store.request(CONNECT_TARGET)?.checks).toBe(2);
  const nearLimit = f.store.request(CONNECT_TARGET)!;
  nearLimit.checks = APP_CONNECT_MAX_CHECKS - 2; f.store.put(nearLimit); f.restart();
  for (let check = 0; check < 2; check++) { f.advance(1); await f.ask(); f.restart(); }
  expect(f.store.request(CONNECT_TARGET)?.checks).toBe(APP_CONNECT_MAX_CHECKS);
  const calls = f.fake.calls.length;
  f.restart(); await f.ask(); expect(f.fake.calls).toHaveLength(calls);
  f.advance(APP_CONNECT_WINDOW_MS); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("expired");
  expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  f.fake.set({ covered: true, installed: true });
  expect((await f.ask()).state).toBe("connected"); expect(f.forms).toHaveLength(1);
});

test("another project's installation needs a person; agent and recommendation decisions grant nothing", async () => {
  const f = fixture(false); await f.ask(); f.fake.set({ covered: true, installed: true });
  f.advance(); await f.tick(); expect(f.store.request(CONNECT_TARGET)?.state).toBe("awaiting_answer");
  f.decide("agent"); f.advance(); await f.tick(); expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
  f.decide("operator", 0, { skipped: true }); f.advance(); await f.tick(); expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
  f.decide("operator", 0, { answers: [{ questionId: APP_CONNECT_QUESTION, options: [], other: true }] }); f.advance(); await f.tick(); expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
  f.decide("member"); f.advance(); await f.tick(); expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
});

test("cancel is terminal even if installation appears later", async () => {
  const f = fixture(); await f.ask(); f.decide("operator", 1); f.advance(); await f.tick();
  f.fake.set({ covered: true, installed: true }); f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("cancelled"); expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
});

test("account installation without coverage replaces the form once and a broad token fails proof", async () => {
  const f = fixture(); await f.ask(); f.fake.set({ installed: true }); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("missing_repository"); expect(f.forms).toHaveLength(2);
  f.restart(); f.advance(); await f.tick(); expect(f.forms).toHaveLength(2);
  f.fake.set({ covered: true, broadToken: true }); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("verification_failed"); expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  f.fake.set({ broadToken: false }); f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
});

test("pending owner, network failure and lost release keep credentials unchanged", async () => {
  const f = fixture(); f.fake.set({ pending: true }); expect((await f.ask()).state).toBe("awaiting_owner");
  f.fake.set({ unreachable: true }); f.advance(); await f.tick(); expect(f.store.request(CONNECT_TARGET)?.state).toBe("awaiting_owner");
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
  f.setTraffic(false); const count = f.fake.calls.length; f.advance(); await f.tick(); expect(f.fake.calls).toHaveLength(count);
});

test("authority and cancellation are rechecked after a held GitHub read", async () => {
  const f = fixture(); await f.ask();
  const discover = f.ports.discover;
  f.ports.discover = async (repository, options) => { const answer = await discover(repository, options); f.setAllowed(false); return answer; };
  await expect(f.ask()).rejects.toMatchObject({ code: "not_permitted" });
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
  f.setAllowed(true);
  f.ports.discover = async (repository, options) => { const answer = await discover(repository, options); f.decide("operator", 1); return answer; };
  f.fake.set({ covered: true, installed: true }); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("cancelled"); expect(f.declarations()).toEqual([CONNECT_SOURCE]);
});

test.each(["repository", "discovery"])("release replacement during initial %s leaves no request or form", async phase => {
  const f = fixture();
  if (phase === "repository") {
    const repository = f.ports.repository;
    f.ports.repository = async slug => { const found = await repository(slug); f.setTraffic(false); return found; };
  } else {
    const discover = f.ports.discover;
    f.ports.discover = async (slug, options) => { const found = await discover(slug, options); f.setTraffic(false); return found; };
  }
  await expect(f.ask()).rejects.toMatchObject({ code: "release_replaced" });
  expect(f.store.request(CONNECT_TARGET)).toBeNull(); expect(f.forms).toHaveLength(0);
});

test("a late discovery or notification cannot overwrite the successor's row", async () => {
  const f = fixture(); await f.ask();
  const discover = f.ports.discover;
  let successor: AppConnectRow | null = null;
  f.ports.discover = async (slug, options) => {
    const found = await discover(slug, options);
    const row = f.store.request(CONNECT_TARGET)!; row.lastError = "successor"; f.store.put(row); successor = f.store.request(CONNECT_TARGET);
    f.setTraffic(false); return found;
  };
  await expect(f.ask()).rejects.toMatchObject({ code: "release_replaced" });
  expect(f.store.request(CONNECT_TARGET)).toEqual(successor);
  f.setTraffic(true); f.ports.discover = discover;
  const row = f.store.request(CONNECT_TARGET)!; row.notifiedState = undefined; f.store.put(row);
  f.ports.notify = async () => {
    const current = f.store.request(CONNECT_TARGET)!; current.lastError = "successor notification"; f.store.put(current); successor = f.store.request(CONNECT_TARGET);
    f.setTraffic(false); return true;
  };
  await expect(f.ask()).rejects.toMatchObject({ code: "release_replaced" });
  expect(f.store.request(CONNECT_TARGET)).toEqual(successor);
});

test.each(["release", "deadline"])("the real form writer checks %s at its commit boundary", async cause => {
  const f = fixture(), publish = f.ports.publish;
  f.ports.publish = (input, row, beforeWrite) => {
    const pending = publish(input, row, beforeWrite);
    if (cause === "release") f.setTraffic(false); else f.advance(APP_CONNECT_WINDOW_MS);
    return pending;
  };
  if (cause === "release") await expect(f.ask()).rejects.toMatchObject({ code: "release_replaced" });
  else expect((await f.ask()).state).toBe("expired");
  const row = f.store.request(CONNECT_TARGET)!;
  expect(findSeatRound(prototypePublicationId(`${row.conversationId}:${row.form!.clientRequestId}`))).toBeUndefined();
  expect(f.forms).toHaveLength(0); expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
});

test("expiration closes a published form whose acknowledgement was lost at release replacement", async () => {
  const f = fixture(), publish = f.ports.publish;
  f.ports.publish = async (input, row, beforeWrite) => { const round = await publish(input, row, beforeWrite); f.setTraffic(false); return round; };
  await expect(f.ask()).rejects.toMatchObject({ code: "release_replaced" });
  expect(f.store.request(CONNECT_TARGET)?.reviewId).toBeUndefined();
  expect(f.forms).toHaveLength(1);
  f.setTraffic(true); f.restart(); f.advance(APP_CONNECT_WINDOW_MS); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("expired");
  expect(findSeatRound(f.forms[0]!.id)?.decision).toMatchObject({ decidedBy: { kind: "agent" }, delivery: { state: "sent" } });
});

test("server links survive Telegram's compact fallback; agents cannot supply links", async () => {
  const f = fixture(); f.fake.set({ privateApp: true }); await f.ask();
  const round = f.forms[0]!;
  const full = renderPrototypeTelegram(round, []), compact = renderPrototypeTelegramSummary(round, []);
  for (const link of round.questions![0]!.links!) for (const rendered of [full, compact]) {
    expect(rendered.markdown).toContain(`<${link.href}>`); expect(rendered.plainText).toContain(link.href);
  }
  expect(prototypePublishSchema.safeParse({ clientRequestId: "hostile-links", title: "Fixture", questions: round.questions }).success).toBe(false);
  for (const value of ["example-owner/.", "example-owner/..", "https://example.invalid/a/b", "example-owner/%2e%2e"]) expect(connectRepository(value)).toBeNull();
  expect(connectRepository("example-owner/example-repo", "another-owner")).toBeNull();
  expect(connectRepository("example-repo", "example-owner")).toBe(CONNECT_SOURCE);
});

test("an unavailable repository id is refused before a form or durable request", async () => {
  const f = fixture(); f.ports.repository = async repository => ({ repository, id: null });
  await expect(f.ask()).rejects.toMatchObject({ code: "repository_id_unavailable" });
  expect(f.forms).toHaveLength(0);
  expect(f.store.request(CONNECT_TARGET)).toBeNull();
  expect(f.declarations()).toEqual([CONNECT_SOURCE]);
});

test("maximum repository names fit the form schema and server links survive the stored round reader", async () => {
  const f = fixture(); await f.ask();
  for (const language of ["en", "uk"] as const) for (const kind of ["public", "private", "existing", "permissions"] as const) {
    const row = structuredClone(f.store.request(CONNECT_TARGET)!);
    row.repository = `${"o".repeat(39)}/${"r".repeat(100)}`;
    row.requestId = `long-${language}-${kind}`;
    row.discovery.context.prerequisite = kind === "private" ? "app_private" : "none";
    if (kind === "existing" || kind === "permissions") {
      row.discovery.installationId = f.fake.targetInstallation;
      row.discovery.installationUrl = `https://github.com/settings/installations/${f.fake.targetInstallation}`;
    }
    if (kind === "permissions") {
      row.permissions = { ...FORGE_APP_ISSUE_PERMISSIONS };
      row.discovery.covered = true;
      row.discovery.missingPermissions = row.discovery.missingAppPermissions = ["issues"];
    }
    const form = appConnectForm(row, language);
    const questions = form.questions!.map(question => { const copy = { ...question }; delete copy.links; return copy; });
    expect(prototypePublishSchema.safeParse({ ...form, questions }).success).toBe(true);
    const published = await f.ports.publish(form, row, () => {});
    expect(findSeatRound(published.id)?.questions).toEqual(form.questions);
  }
});

test("own permission form and Telegram say GitHub grant completes automatically; foreign project asks for a person", async () => {
  const f = fixture(); f.fake.set({ covered: true, installed: true });
  await f.ask({ ...FORGE_APP_ISSUE_PERMISSIONS });
  const ownQuestion = f.forms[0]!.questions![0]!.text;
  expect(ownQuestion).toContain("Accept the updated permissions on GitHub");
  expect(ownQuestion).toContain("no answer here is needed");
  expect(ownQuestion).not.toContain("Confirm here after");
  expect(JSON.stringify(f.telegram[0])).toContain(ownQuestion);
  const ownRow = structuredClone(f.store.request(CONNECT_TARGET)!);
  expect(appConnectForm(ownRow, "uk").questions![0]!.text).toContain("відповідати тут не потрібно");
  const foreignRow = structuredClone(f.store.request(CONNECT_TARGET)!);
  foreignRow.ownRepository = false;
  expect(appConnectForm(foreignRow, "en").questions![0]!.text).toContain("Confirm here after the GitHub steps");
  expect(appConnectForm(foreignRow, "uk").questions![0]!.text).toContain("Підтвердьте тут після кроків на GitHub");
});

test("a request naming only issues retains the existing metadata token policy", async () => {
  const f = fixture(); f.fake.set({ installed: true, covered: true });
  expect((await f.ask({ issues: "write" })).missingPermissions).toEqual(["issues"]);
  f.decide(); f.fake.set({ permissions: { ...FORGE_APP_PERMISSIONS, issues: "write" }, registrationPermissions: { ...FORGE_APP_PERMISSIONS, issues: "write" } });
  f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  expect(f.fake.calls.filter(c => c.method === "POST").map(c => c.body)).toEqual(Array.from({ length: 2 }, () => ({ repositories: ["other-repo"], permissions: { issues: "write", metadata: "read" } })));
});

test("an own-repository permission grant confirms once across restart", async () => {
  const f = fixture();
  f.fake.set({ covered: true, installed: true });
  expect((await f.ask({ issues: "write" })).state).toBe("missing_permissions");
  expect(f.store.request(CONNECT_TARGET)?.missingPermissionsAtRequest).toEqual(["issues"]);
  f.fake.set({ permissions: { ...FORGE_APP_PERMISSIONS, issues: "write" },
    registrationPermissions: { ...FORGE_APP_PERMISSIONS, issues: "write" } });
  f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  expect(f.declarations()).toContain(CONNECT_TARGET);
  expect(f.forms).toHaveLength(1);
  expect(f.notifications.filter(n => n.state === "connected")).toHaveLength(1);
});

test("another project's permission grant does not replace the person's form choice", async () => {
  const f = fixture(false); f.fake.set({ covered: true, installed: true });
  expect((await f.ask({ issues: "write" })).state).toBe("missing_permissions");
  f.fake.set({ permissions: { ...FORGE_APP_PERMISSIONS, issues: "write" },
    registrationPermissions: { ...FORGE_APP_PERMISSIONS, issues: "write" } });
  f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("awaiting_answer");
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(false);
  expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  f.decide(); f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
});

test("a connected fast path repairs a missing credential and a missing declaration", async () => {
  const f = fixture(); await f.ask(); f.fake.set({ installed: true, covered: true });
  f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  f.fake.items.delete(CONNECT_TARGET);
  expect((await f.ask({ ...FORGE_APP_PERMISSIONS }, "repair-credential")).state).toBe("connected");
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(true);
  const declaration = path.join(process.env.LLV_STATE_DIR!, "forge-app-repositories.json");
  fs.writeFileSync(declaration, JSON.stringify([CONNECT_SOURCE]));
  expect((await f.ask({ ...FORGE_APP_PERMISSIONS }, "repair-declaration")).state).toBe("connected");
  expect(f.declarations()).toContain(CONNECT_TARGET);
});

test("a permission proof race retains validated missing keys through restart and expiry", async () => {
  const f = fixture(); f.fake.set({ covered: true, installed: true });
  await f.ask({ issues: "write" });
  f.fake.set({ permissions: { ...FORGE_APP_PERMISSIONS, issues: "write" },
    registrationPermissions: { ...FORGE_APP_PERMISSIONS, issues: "write" } });
  const discover = f.ports.discover;
  let refusedProof = false;
  f.ports.discover = async (repository, options) => {
    if (options.store !== undefined && !refusedProof) {
      refusedProof = true;
      throw new AppConnectError("missing_permissions", 503, undefined, "issues");
    }
    return discover(repository, options);
  };
  f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)).toMatchObject({
    state: "missing_permissions", lastError: "issues", discovery: { missingPermissions: ["issues"] },
  });
  f.restart(); f.advance(APP_CONNECT_WINDOW_MS); await f.tick();
  expect(f.store.request(CONNECT_TARGET)).toMatchObject({
    state: "expired", discovery: { missingPermissions: ["issues"] },
  });
});

test("real helper child permission race flows through the service, restart and expiry notice", async () => {
  const f = fixture(), basePath = path.join(process.env.HOME!, "app-connect-child"), bin = path.join(basePath, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const credentialFile = path.join(basePath, "credentials.json"), keyFile = path.join(basePath, "key.pem");
  const preload = path.join(basePath, "preload.ts"), storeScript = path.join(basePath, "secret-tool.ts");
  fs.writeFileSync(keyFile, f.fake.pem, { mode: 0o600 });
  fs.writeFileSync(credentialFile, JSON.stringify([[CONNECT_SOURCE, f.initialItem]]), { mode: 0o600 });
  const fixtureModule = fileURLToPath(new URL("./appConnect.fixture.ts", import.meta.url));
  fs.writeFileSync(preload, `import fs from 'node:fs'; import {createPublicKey} from 'node:crypto'; import {fakeAppConnection,CONNECT_TARGET} from ${JSON.stringify(fixtureModule)};
    Object.defineProperty(process,'platform',{value:'linux'});
    const pem=fs.readFileSync(${JSON.stringify(keyFile)},'utf8'), fake=fakeAppConnection(CONNECT_TARGET,{pem,publicKey:createPublicKey(pem)});
    const permissions={contents:'write',pull_requests:'write',metadata:'read',...(process.env.CONNECT_FAKE_GRANT_ISSUES==='1'?{issues:'write'}:{})};
    fake.set({installed:true,covered:true,permissions,registrationPermissions:permissions});
    if(process.env.CONNECT_FAKE_DROP_ISSUES==='1'){const request=fake.ports.request;let reads=0;fake.ports.request=async(method,target,options)=>{if(method==='GET'&&target===\`repos/\${CONNECT_TARGET}/installation\`&&++reads===3)fake.set({permissions:{contents:'write',pull_requests:'write',metadata:'read'}});return request(method,target,options);};}
    globalThis.fetch=async(url,init)=>{const target=String(url).replace('https://api.github.com/',''),token=new Headers(init.headers).get('authorization')?.replace(/^Bearer /,'');const answer=await fake.ports.request(init.method,target,{token,body:init.body?JSON.parse(init.body):undefined});return new Response(answer.status===204?null:JSON.stringify(answer.body),{status:answer.status});};`);
  fs.writeFileSync(storeScript, `import fs from 'node:fs';const file=${JSON.stringify(credentialFile)}, values=new Map(JSON.parse(fs.readFileSync(file,'utf8'))), args=process.argv, repo=args.at(-1);if(args[2]==='lookup'){if(values.has(repo))process.stdout.write(values.get(repo));else process.exitCode=1;}else{let raw='';for await(const chunk of process.stdin)raw+=chunk;values.set(repo,raw);fs.writeFileSync(file,JSON.stringify([...values]));}`);
  const secretTool = path.join(bin, "secret-tool");
  fs.writeFileSync(secretTool, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${storeScript.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
  try {
    f.ports.discover = async (repository, options) => {
      const source = { ...process.env, CONNECT_FAKE_GRANT_ISSUES: process.env.CONNECT_FAKE_GRANT_ISSUES ?? "0", CONNECT_FAKE_DROP_ISSUES: process.env.CONNECT_FAKE_DROP_ISSUES ?? "1",
        [FORGE_REPOSITORIES_ENV]: CONNECT_SOURCE, [FORGE_AUDIT_ENV]: path.join(process.env.LLV_STATE_DIR!, "forge-app-tokens.ndjson") };
      const helper = path.join(agentForgeDir(source), "forge-app-token.mjs");
      const args = [process.execPath, "--preload", preload, helper, "app-connect", "--repository", repository, "--from", CONNECT_SOURCE,
        "--permissions", JSON.stringify(options.permissions), ...(options.context ? ["--context", JSON.stringify(options.context)] : []),
        ...(options.store !== undefined ? ["--store", String(options.store)] : []),
        ...(options.expectedRepositoryId !== undefined ? ["--expected-repository-id", String(options.expectedRepositoryId)] : [])];
      const child = Bun.spawn(args, { env: source, cwd: process.env.HOME!, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (exit !== 0) throw appConnectHelperRefusal(stderr, options.permissions);
      return JSON.parse(stdout);
    };
    expect((await f.ask({ issues: "write" })).state).toBe("missing_permissions");
    process.env.CONNECT_FAKE_GRANT_ISSUES = "1";
    f.advance(); f.restart(); await f.tick();
    expect(f.store.request(CONNECT_TARGET)).toMatchObject({ state: "missing_permissions", discovery: { missingPermissions: ["issues"] } });
    f.advance(APP_CONNECT_WINDOW_MS); f.restart(); await f.tick();
    const row = f.store.request(CONNECT_TARGET)!;
    expect(row.state).toBe("expired");
    expect(appConnectSeatNotice(row)).toContain("still missing: issues");
    expect(new Map(JSON.parse(fs.readFileSync(credentialFile, "utf8"))).has(CONNECT_TARGET)).toBe(true);
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    delete process.env.CONNECT_FAKE_GRANT_ISSUES; delete process.env.CONNECT_FAKE_DROP_ISSUES;
  }
});

test("publication refuses unsafe server links before storing any round", async () => {
  const f = fixture(); await f.ask();
  for (const href of ["http://github.com/settings", "https://github.com.example.invalid/settings", "javascript:alert(1)", "https://github.com/a\n>bad"]) {
    const form = structuredClone(f.store.request(CONNECT_TARGET)!.form!);
    form.clientRequestId = "unsafe-server-link"; form.questions![0]!.links = [{ label: "Fixture", href }];
    await expect(f.ports.publish(form, f.store.request(CONNECT_TARGET)!, () => {})).rejects.toThrow();
  }
  expect(f.forms).toHaveLength(1);
});

test("declaration serializes concurrent additions, rejects corrupt state and checks authority inside its lock", async () => {
  const file = path.join(process.env.LLV_STATE_DIR!, "declarations.json");
  await Promise.all([declareForgeAppRepository(CONNECT_SOURCE, file), declareForgeAppRepository(CONNECT_TARGET, file), declareForgeAppRepository(CONNECT_SOURCE.toUpperCase(), file)]);
  expect(forgeAppRepositories(file).map(value => value.toLowerCase()).sort()).toEqual([CONNECT_SOURCE, CONNECT_TARGET]);
  fs.writeFileSync(file, "{}");
  await expect(declareForgeAppRepository(CONNECT_SOURCE, file)).rejects.toThrow();
  expect(fs.readFileSync(file, "utf8")).toBe("{}");
  const { withFileTransaction, withFileTransactionSync, FileTransactionBusyError } = await import("@/lib/state/fileTransaction");
  fs.writeFileSync(file, "[]");
  const pendingDeclaration = declareForgeAppRepository(CONNECT_SOURCE, file);
  expect(() => withFileTransactionSync(file, "fixture", () => { throw new Error("sync writer admitted"); })).toThrow(FileTransactionBusyError);
  await pendingDeclaration;
  fs.writeFileSync(file, "[]");
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), acquired = new Promise<void>(resolve => { entered = resolve; });
  const owner = withFileTransaction(file, "fixture", async () => { entered(); await held; });
  await acquired;
  let allowed = true;
  const write = declareForgeAppRepository(CONNECT_SOURCE, file, () => { if (!allowed) throw new Error("authority changed"); });
  allowed = false; release(); await owner;
  await expect(write).rejects.toThrow("authority changed");
  expect(forgeAppRepositories(file)).toEqual([]);
});

test("a failed declaration after proof recovers without a second form or completion report", async () => {
  const f = fixture(); await f.ask(); f.fake.set({ covered: true, installed: true });
  const declare = f.ports.declare;
  f.ports.declare = async () => { throw new Error("fixture interruption after proof"); };
  f.advance(); await f.tick();
  expect(f.fake.items.has(CONNECT_TARGET)).toBe(true); expect(f.declarations()).toEqual([CONNECT_SOURCE]);
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("verification_failed");
  f.ports.declare = declare; f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  expect(f.forms).toHaveLength(1); expect(f.notifications.filter(n => n.state === "connected")).toHaveLength(1);
});

test("restart after a committed declaration and lost acknowledgement finishes one request", async () => {
  const f = fixture(); await f.ask(); f.fake.set({ covered: true, installed: true });
  const declare = f.ports.declare;
  let interrupted = false;
  f.ports.declare = async (repository, beforeWrite) => {
    const changed = await declare(repository, beforeWrite);
    if (!interrupted) { interrupted = true; throw new Error("fixture lost declaration acknowledgement"); }
    return changed;
  };
  f.advance(); await f.tick();
  expect(f.declarations()).toEqual([CONNECT_SOURCE, CONNECT_TARGET]);
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("verification_failed");
  expect(f.notifications.filter(n => n.state === "connected")).toHaveLength(0);
  f.restart(); f.advance(); await f.tick();
  expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  expect(f.forms).toHaveLength(1); expect(f.notifications.filter(n => n.state === "connected")).toHaveLength(1);
});

test("persisted budget is used by a fresh worker process", async () => {
  const f = fixture(); await f.ask();
  const row = f.store.request(CONNECT_TARGET)!;
  row.checks = APP_CONNECT_MAX_CHECKS; row.nextAt = CONNECT_NOW; f.store.put(row);
  const filename = path.join(process.env.HOME!, "restart-check.ts");
  fs.writeFileSync(filename, `
    import {AppConnectService} from ${JSON.stringify(new URL("./appConnect.ts", import.meta.url).href)};
    import {AppConnectStore} from ${JSON.stringify(new URL("./appConnectStore.ts", import.meta.url).href)};
    const store=new AppConnectStore(); let discovers=0;
    const service=new AppConnectService(store,{ now:()=>${CONNECT_NOW},ownsTraffic:()=>true,discover:async()=>{discovers++;throw Error('unexpected check');},
      round:()=>undefined,notify:async()=>true,close:()=>{},publish:async()=>{throw Error('duplicate form');},telegram:async()=>{},declare:async()=>{throw Error('unexpected declaration');},own:()=>true,repository:async()=>{throw Error('unexpected lookup');} });
    await service.tick(); console.log(JSON.stringify({checks:store.request(${JSON.stringify(CONNECT_TARGET)}).checks,discovers}));
  `);
  const child = Bun.spawn([process.execPath, filename], { cwd: process.cwd(), env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
  expect(JSON.parse(stdout)).toEqual({ checks: APP_CONNECT_MAX_CHECKS, discovers: 0 });
});

test("the production poller wakes an idle owner and advances a confirmed installation", async () => {
  const f = fixture(); await f.ask(); f.fake.set({ installed: true, covered: true }); f.advance();
  const originalTimer = globalThis.setTimeout;
  const handle = originalTimer(() => {}, 60_000); handle.unref();
  let wake: (() => void) | undefined;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
    if (delay === 30_000) { wake = callback; return handle; }
    return originalTimer(callback, delay, ...args);
  }) as typeof setTimeout);
  let completed!: () => void;
  const notified = new Promise<void>(resolve => { completed = resolve; });
  const notify = f.ports.notify;
  f.ports.notify = async row => { const result = await notify(row); if (row.state === "connected") completed(); return result; };
  try {
    setAppConnectServiceForTests(f.service()); startAppConnectPoller();
    expect(wake).toBeDefined(); wake!(); await notified;
    expect(f.store.request(CONNECT_TARGET)?.state).toBe("connected");
  } finally { setAppConnectServiceForTests(undefined); timer.mockRestore(); clearTimeout(handle); }
});
