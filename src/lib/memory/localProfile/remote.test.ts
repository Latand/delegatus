import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { readStateCollectionSelection } from "@/lib/state/sqliteStateStore";
import { roleMemoryCollection } from "../roleStore";
import { getPanel, postAction } from "./http";
import { inProfileInstall, profileInstallPaths } from "./install.fixture";
import { createProfile, bindRemote, syncProfile, profilePanel, profileSyncTick } from "./service";
import { ProfileTransport, remoteAddress } from "./remote";
import { addFixtureRule, fixtureCommands, fixtureProxy, forgeUrl, forgeSshUrl, customUrl, type FixturePorts } from "./remote.fixture";
import { PROFILE_REF } from "./format";
import { FORGE_REPOSITORIES_ENV } from "../../../../bin/forge-app-token.mjs";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trimEnd();
const explicit = promisify(execFile);
function remote(root: string, name = "tiles.git") {
  const directory = path.join(root, name);
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", directory);
  return directory;
}
function commands(ports: FixturePorts) {
  const method = fixtureCommands(ProfileTransport.prototype.command, ports);
  return spyOn(ProfileTransport.prototype, "command").mockImplementation(method);
}
async function api(body?: object) {
  const origin = "http://127.0.0.1";
  const req = new NextRequest(origin + "/api/memory-profile", { method: body ? "POST" : "GET",
    headers: { origin, host: "127.0.0.1", cookie: "llv_operator=" + soloBrowserSession(), "sec-fetch-site": "same-origin" },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await (body ? postAction(req) : getPanel(req));
  expect(res.status).toBe(200);
  return res.json();
}

test("public or unverified storage stops before any push and the owner can read the reason", () => inProfileInstall(async root => {
  const directory = remote(root);
  const before = git(directory, "count-objects", "-v");
  const profile = (await createProfile("Trays", "en", [])).profile!;
  let anonymous = false, isPrivate: boolean | null = false, pushes = 0, probes = 0, openOn = Infinity;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ private: isPrivate, full_name: "trays/profile" }) });
  const sshConfig = path.join(root, "ssh-config");
  fs.writeFileSync(sshConfig, "Host tiles.invalid\n  HostName github.com\n");
  const mock = commands({ directory, sshConfig, anonymous: () => ++probes === openOn || anonymous, beforePush: async () => { pushes++; },
    forge: async () => { const read = await fetch(server.url); return { code: 0, text: await read.text() }; } });
  try {
    const bind = (url: string, confirmAccess = true) => api({ action: "bind", url, confirmAccess });
    const stopped = async (detail: string) => {
      expect(await api()).toMatchObject({ state: "stopped", profile: { base: profile.base, lastSync: { outcome: "failed", detail } } });
      expect(pushes).toBe(0);
      expect(git(directory, "count-objects", "-v")).toBe(before);
    };
    await bind("ssh://tiles.invalid/trays/profile", true);
    await stopped("remote_rewritten");
    await bind(forgeUrl);
    await stopped("remote_public");
    isPrivate = true;
    anonymous = true;
    await bind(forgeUrl);
    await stopped("remote_public");
    await bind(customUrl);
    await stopped("remote_public");
    anonymous = false;
    isPrivate = null;
    await bind(forgeUrl);
    await stopped("visibility_unknown");
    await bind(customUrl, false);
    await stopped("visibility_confirmation_required");
    // The second read changes after fetch, immediately before push.
    isPrivate = true;
    openOn = probes + 2;
    await bind(forgeUrl);
    await stopped("remote_public");
    expect(await bind(forgeSshUrl)).toMatchObject({ state: "remote", profile: { storage: { visibility: "private-verified" } } });
    const accepted = await bind(customUrl);
    expect(accepted.profile.storage).toMatchObject({ visibility: "owner-confirmed" });
    expect(Date.parse(accepted.profile.storage.confirmedAt)).toBeGreaterThan(0);
    expect(git(directory, "rev-parse", PROFILE_REF)).toBe(profile.base!);
    expect(await api({ action: "unbind" })).toMatchObject({ state: "local" });
  } finally { mock.mockRestore(); server.stop(true); }
}), 30_000);

function tlsFixture(root: string, directory: string) {
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Fixture CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=fixture", "-keyout", "server.key", "-out", "server.csr");
  fs.writeFileSync(path.join(root, "extensions"), "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n");
  openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "2",
    "-days", "1", "-extfile", "extensions", "-out", "server.pem");
  const advertisement = Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"),
    execFileSync("git", ["upload-pack", "--stateless-rpc", "--advertise-refs", directory])]);
  return { tls: { cert: Bun.file(path.join(root, "server.pem")), key: Bun.file(path.join(root, "server.key")) },
    advertise: () => new Response(advertisement, { headers: { "Content-Type": "application/x-git-upload-pack-advertisement" } }) };
}

test("the anonymous HTTPS probe shares transfer trust and stops when the repository opens", () => inProfileInstall(async root => {
  const directory = remote(root);
  const before = git(directory, "count-objects", "-v");
  const { tls, advertise } = tlsFixture(root, directory);
  let reads = 0, unexpectedRequests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "GET" || url.pathname !== "/profile/info/refs" || url.search !== "?service=git-upload-pack") {
        unexpectedRequests++;
        return new Response(null, { status: 403 });
      }
      if (++reads === 1) return new Response(null, { status: 403 });
      return advertise();
    } });
  const original = process.env.GIT_SSL_CAINFO;
  try {
    const profile = (await createProfile("Trays", "en", [])).profile!;
    const bind = () => api({ action: "bind", url: new URL("/profile", server.url).href, confirmAccess: true });
    process.env.GIT_SSL_CAINFO = path.join(root, "absent-ca");
    expect(await bind()).toMatchObject({ state: "stopped", profile: { base: profile.base, lastSync: { detail: "visibility_unknown" } } });
    expect(reads).toBe(0);
    process.env.GIT_SSL_CAINFO = path.join(root, "ca.pem");
    expect(await bind()).toMatchObject({ state: "stopped", profile: { base: profile.base, lastSync: { detail: "remote_public" } } });
    // Access refusal, two fetch discovery reads on an empty main, pre-push anonymous read.
    expect(reads).toBe(4);
    expect(unexpectedRequests).toBe(0);
    expect(git(directory, "count-objects", "-v")).toBe(before);
  } finally {
    if (original === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = original;
    server.stop(true);
  }
}), 30_000);

test("HTTPS discovery and the pre-push check keep the same proxy route", () => inProfileInstall(async root => {
  const directory = remote(root);
  const before = git(directory, "count-objects", "-v");
  const { tls, advertise } = tlsFixture(root, directory);
  let directReads = 0, denyOnce = false;
  const direct = Bun.serve({ hostname: "127.0.0.1", port: 0, tls, fetch() {
    directReads++;
    return new Response(null, { status: 403 });
  } });
  const requests: string[] = [];
  const publicEndpoint = Bun.serve({ hostname: "127.0.0.1", port: 0, tls, fetch(req) {
    const url = new URL(req.url);
    requests.push([req.method, req.headers.get("host"), url.pathname + url.search].join(" "));
    if (denyOnce) {
      denyOnce = false;
      process.env.no_proxy = "*";
      return new Response(null, { status: 403 });
    }
    return advertise();
  } });
  let proxy: Awaited<ReturnType<typeof fixtureProxy>> | undefined;
  const ca = process.env.GIT_SSL_CAINFO;
  try {
    proxy = await fixtureProxy(direct.url.host, Number(publicEndpoint.url.port));
    process.env.GIT_SSL_CAINFO = path.join(root, "ca.pem");
    const profile = (await createProfile("Trays", "en", [])).profile!;
    const bind = () => api({ action: "bind", url: new URL("/profile", direct.url).href, confirmAccess: true });
    const stopped = (detail: string) => ({ state: "stopped", profile: { base: profile.base, lastSync: { detail } } });
    const read = "GET " + direct.url.host + " /profile/info/refs?service=git-upload-pack";
    const credentialed = new URL(proxy.url);
    credentialed.username = "fixture";
    process.env.https_proxy = credentialed.href;
    expect(await bind()).toMatchObject(stopped("visibility_unknown"));
    expect(requests).toEqual([]);
    process.env.https_proxy = proxy.url;
    expect(await bind()).toMatchObject(stopped("remote_public"));
    expect(requests).toEqual([read]);

    delete process.env.https_proxy;
    process.env.ALL_PROXY = proxy.url;
    denyOnce = true;
    requests.length = 0;
    expect(await bind()).toMatchObject(stopped("remote_public"));
    expect(requests).toEqual([read, read, read, read]);
    expect(directReads).toBe(0);
    expect(git(directory, "count-objects", "-v")).toBe(before);
  } finally {
    if (ca === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = ca;
    direct.stop(true);
    publicEndpoint.stop(true);
    await proxy?.close();
  }
}), 30_000);

test("invalid transport and credential-bearing addresses cannot reach a child", () => {
  const withUser = new URL(customUrl);
  withUser.username = "fixture";
  for (const url of ["file:///fixture", "ext::fixture", "--upload-pack", withUser.href,
    "https://tiles.invalid/../other", "https://tiles.invalid/tray?key=x", "https://github.com/only"])
    expect(() => remoteAddress(url)).toThrow("invalid_remote");
  expect(remoteAddress(["git", "tiles.invalid:group/repo"].join("@")).https).toBe("https://tiles.invalid/group/repo");
  expect(remoteAddress("ssh://ssh.github.com:443/trays/profile")).toMatchObject({ github: true, https: forgeUrl });
});

test("unreachable and hung children leave rules and the agreed commit intact", () => inProfileInstall(async root => {
  const directory = remote(root);
  const ports: FixturePorts = { directory };
  const mock = commands(ports);
  try {
    const original = (await createProfile("Trays", "en", [])).profile!;
    await bindRemote(customUrl, true);
    const store = roleMemoryCollection(true)!;
    store.boundedPatch(1, tx => tx.put({ kind: "scope", scope: "machine", revision: 1, active: [], history: [] }));
    const scope = store.get("s:machine"), revision = store.revision();
    ports.directory = path.join(root, "missing");
    expect(await syncProfile()).toMatchObject({ state: "stopped", profile: { base: original.base,
      dirty: true, lastSync: { detail: "remote_unreachable", origin: "owner" } } });
    ports.directory = directory;
    const binding = () => JSON.parse(readStateCollectionSelection(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"),
      "memory_profile_sync", { keys: ["binding"] })!.rows[0].valueJson);
    const budget = 3000;
    let deadline = 0;
    ports.hang = { pidFile: path.join(root, "child"), started(childDeadline) {
      const { lastStart, attempt } = binding();
      expect(attempt).toMatchObject({ origin: "owner", deadline: lastStart + budget });
      expect(childDeadline).toBe(attempt.deadline);
      deadline = attempt.deadline;
    } };
    await syncProfile(budget);
    const finished = binding();
    expect(finished.attempt).toBeUndefined();
    expect(finished.lastSync).toMatchObject({ origin: "owner", detail: "git_deadline" });
    expect(Date.parse(finished.lastSync.at)).toBeGreaterThanOrEqual(deadline);
    expect(deadline).toBeGreaterThan(0);
    expect(await profilePanel()).toMatchObject({ state: "stopped", profile: { base: original.base, commitCount: 1,
      lastSync: { outcome: "failed", detail: "git_deadline", origin: "owner" } } });
    const pid = Number(fs.readFileSync(ports.hang.pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(store.get("s:machine")).toEqual(scope);
    expect(store.revision()).toBe(revision);
    expect(git(directory, "rev-parse", PROFILE_REF)).toBe(original.base!);
  } finally { mock.mockRestore(); }
}), 30_000);

test("two installs race one lease, refetch and land both independent commits", () => inProfileInstall(async root => {
  const directory = remote(root);
  const profile = (await createProfile("Trays", "en", [])).profile!;
  const mock = commands({ directory });
  try { expect((await bindRemote(customUrl, true)).state).toBe("remote"); } finally { mock.mockRestore(); }
  // Both installs start at the same accepted tree. Each has its own SQLite
  // database, profile repository, config, home and temp directory.
  const installs = ["a", "b"].map(id => ({ ...process.env, ...profileInstallPaths(path.join(root, id)) } as NodeJS.ProcessEnv));
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    for (const env of installs) {
      db.query("VACUUM INTO ?").run(path.join(env.LLV_STATE_DIR!, "state.sqlite"));
      fs.cpSync(path.join(process.env.LLV_STATE_DIR!, "profiles"), path.join(env.LLV_STATE_DIR!, "profiles"), { recursive: true });
    }
  } finally { db.close(); }
  let arrivals = 0, release!: () => void;
  const together = new Promise<void>(resolve => { release = resolve; });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch() {
    if (++arrivals === 2) release();
    await together;
    return new Response("ready");
  } });
  const code = `
    import { ProfileTransport } from "./src/lib/memory/localProfile/remote";
    import { fixtureCommands, addFixtureRule } from "./src/lib/memory/localProfile/remote.fixture";
    import { syncProfile } from "./src/lib/memory/localProfile/service";
    const [repo, gate, letter] = process.argv.slice(1);
    let rejected = 0;
    ProfileTransport.prototype.command = fixtureCommands(ProfileTransport.prototype.command, { directory: repo,
      beforePush: async () => { await fetch(gate, { signal: AbortSignal.timeout(15000) }); },
      afterPush: ok => { if (!ok) rejected++; } });
    addFixtureRule(letter, "project:repo-" + letter.repeat(32));
    addFixtureRule(letter === "a" ? "c" : "d", "machine");
    const panel = await syncProfile();
    console.log(JSON.stringify({ panel, rejected }));
  `;
  try {
    const runs = await Promise.allSettled(installs.map((env, i) => explicit(process.execPath,
      ["--no-env-file", "-e", code, directory, server.url.href, i ? "b" : "a"], { env, timeout: 35_000 })));
    const results = runs.map(run => {
      if (run.status === "rejected") throw run.reason;
      return JSON.parse(run.value.stdout.trim().split("\n").at(-1)!);
    });
    expect(results.map(item => item.panel.profile.lastSync.outcome)).toEqual(["synced", "synced"]);
    expect(results.map(item => item.rejected).sort()).toEqual([0, 1]);
    expect(arrivals).toBe(3);
    const parents = git(directory, "show", "-s", "--format=%P", PROFILE_REF).split(" ");
    expect(parents).toHaveLength(2);
    for (const parent of parents) expect(git(directory, "rev-parse", parent + "^")).toBe(profile.base!);
    const projects = (ref: string) => JSON.parse(git(directory, "show", ref + ":profile.json")).projects;
    const expected = ["a", "b"].map(letter => "repo-" + letter.repeat(32));
    expect(projects(profile.base!)).toEqual({});
    expect(parents.map(parent => Object.keys(projects(parent))).sort()).toEqual(expected.map(key => [key]));
    expect(Object.keys(projects(PROFILE_REF)).sort()).toEqual(expected);
    for (const letter of ["c", "d"]) expect(git(directory, "show",
      PROFILE_REF + ":machine/r_" + letter.repeat(16) + ".md")).toContain("Use tray " + letter);
    for (const letter of ["a", "b"]) expect(git(directory, "show",
      PROFILE_REF + ":projects/repo-" + letter.repeat(32) + "/r_" + letter.repeat(16) + ".md")).toContain("Use tray " + letter);
  } finally { release(); server.stop(true); }
}), 50_000);

test("quiet revisions, curator completion and incoming polls share persisted admission", () => inProfileInstall(async root => {
  const directory = remote(root);
  const mock = commands({ directory });
  const epoch = Date.parse("2026-01-01T10:00:00.000Z");
  const minute = 60_000;
  let now = epoch;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const origin = async () => (await profilePanel()).profile?.lastSync?.origin;
  try {
    await createProfile("Trays", "en", []);
    await bindRemote(customUrl, true);
    const store = roleMemoryCollection(true)!;
    const change = (revision: number) => store.boundedPatch(1, tx => tx.put({ kind: "scope", scope: "machine", revision, active: [], history: [] }));
    change(1);
    await profileSyncTick();
    now += 8 * minute;
    change(2);
    await profileSyncTick();
    now += 9 * minute;
    await profileSyncTick();
    expect(await origin()).toBe("bind");
    now += minute;
    await profileSyncTick();
    expect(await origin()).toBe("quiet");

    const { curationCollection } = await import("../curation/store");
    curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "machine", current: null, lastSucceededAt: new Date(now + minute).toISOString() }));
    // A fresh process observes the same ten-minute admission interval.
    const child = await explicit(process.execPath, ["--no-env-file", "-e", `
      import { profileSyncTick, profilePanel } from "./src/lib/memory/localProfile/service";
      import { ProfileTransport } from "./src/lib/memory/localProfile/remote";
      ProfileTransport.prototype.command = () => { throw Error("Unexpected transport during cooldown"); };
      await profileSyncTick(Number(process.argv[1]));
      console.log((await profilePanel()).profile.lastSync.origin);
    `, String(now + 9 * minute)], { timeout: 15_000 });
    expect(child.stdout.trim().split("\n").at(-1)).toBe("quiet");
    now += 10 * minute;
    await profileSyncTick();
    expect(await origin()).toBe("curator");
    now += 29 * minute;
    await profileSyncTick();
    expect(await origin()).toBe("curator");
    now += minute;
    await profileSyncTick();
    expect(await origin()).toBe("interval");
    await syncProfile();
    expect(await origin()).toBe("owner");
  } finally { clock.mockRestore(); mock.mockRestore(); }
}), 40_000);

test("restart reconciles a push accepted just before the child lost its response", () => inProfileInstall(async root => {
  const directory = remote(root);
  const profile = (await createProfile("Trays", "en", [])).profile!;
  const interrupted = await explicit(process.execPath, ["--no-env-file", "-e", `
    import { bindRemote } from "./src/lib/memory/localProfile/service";
    import { ProfileTransport } from "./src/lib/memory/localProfile/remote";
    import { fixtureCommands, customUrl } from "./src/lib/memory/localProfile/remote.fixture";
    ProfileTransport.prototype.command = fixtureCommands(ProfileTransport.prototype.command, {
      directory: process.argv[1], afterPush: ok => { if (ok) process.exit(0); }
    });
    await bindRemote(customUrl, true);
    throw Error("Missed interruption");
  `, directory], { timeout: 20_000 });
  expect(interrupted.stderr).not.toContain("Missed interruption");
  expect(git(directory, "rev-parse", PROFILE_REF)).toBe(profile.base!);
  expect((await profilePanel()).state).toBe("syncing");
  const mock = commands({ directory, beforePush: async () => { throw Error("Repeated delivery"); } });
  try {
    await expect(syncProfile()).rejects.toThrow("sync_in_progress");
    await profileSyncTick(Date.now() + 61_000);
    expect(await profilePanel()).toMatchObject({ state: "stopped", profile: { lastSync: { detail: "git_deadline", origin: "bind" } } });
    expect(await syncProfile()).toMatchObject({ state: "remote", profile: { base: profile.base, dirty: false, lastSync: { origin: "owner" } } });
  } finally { mock.mockRestore(); }
}), 30_000);

test("a configured push rewrite receives no profile objects", () => inProfileInstall(async root => {
  const directory = remote(root);
  const mock = commands({ directory, beforePush: async () => { throw Error("Unexpected push"); } });
  try {
    await createProfile("Trays", "en", []);
    git(root, "config", "--global", "url.https://elsewhere.invalid/other.pushInsteadOf", customUrl);
    expect(await bindRemote(customUrl, true)).toMatchObject({ state: "stopped", profile: { lastSync: { detail: "remote_rewritten" } } });
    expect(git(directory, "for-each-ref")).toBe("");
  } finally { mock.mockRestore(); }
}), 20_000);

test("a declared App rewrite from an owner-confirmed alias stops before transfer", () => inProfileInstall(async root => {
  const alias = "https://tiles.github.com/trays/profile";
  const checked = remote(root), canonical = remote(root, "canonical.git");
  const before = git(canonical, "count-objects", "-v");
  const previous = process.env[FORGE_REPOSITORIES_ENV];
  const mock = commands({ directory: checked, forgeRouting: { alias, canonicalDirectory: canonical } });
  try {
    delete process.env[FORGE_REPOSITORIES_ENV];
    const profile = (await createProfile("Trays", "en", [])).profile!;
    expect(await api({ action: "bind", url: alias, confirmAccess: true })).toMatchObject({ state: "remote" });
    expect(git(checked, "rev-parse", PROFILE_REF)).toBe(profile.base!);
    process.env[FORGE_REPOSITORIES_ENV] = "trays/profile";
    addFixtureRule("a", "machine");
    expect(await api({ action: "sync" })).toMatchObject({ state: "stopped", profile: { base: profile.base,
      lastSync: { detail: "remote_rewritten" } } });
    expect(git(checked, "rev-parse", PROFILE_REF)).toBe(profile.base!);
    expect(git(canonical, "for-each-ref")).toBe("");
    expect(git(canonical, "count-objects", "-v")).toBe(before);
  } finally {
    mock.mockRestore();
    if (previous === undefined) delete process.env[FORGE_REPOSITORIES_ENV];
    else process.env[FORGE_REPOSITORIES_ENV] = previous;
  }
}), 30_000);

test("a changed destination between preflight and push receives zero objects", () => inProfileInstall(async root => {
  const checked = remote(root), unchecked = remote(root, "other.git");
  const original = git(unchecked, "count-objects", "-v");
  const profile = (await createProfile("Trays", "en", [])).profile!;
  const local = path.join(process.env.LLV_STATE_DIR!, "profiles", profile.profileId + ".git");
  const mock = commands({ directory: checked, beforePush: async () => {
    git(local, "config", "remote.profile-endpoint.pushurl", unchecked);
    git(root, "config", "--global", "url." + unchecked + ".pushInsteadOf", customUrl);
  } });
  try {
    expect(await bindRemote(customUrl, true)).toMatchObject({ state: "remote" });
    expect(git(local, "-c", "remote.profile-endpoint.url=" + customUrl, "remote", "get-url", "--push", "profile-endpoint")).toBe(unchecked);
    expect(git(checked, "rev-parse", PROFILE_REF)).toBe(profile.base!);
    expect(git(unchecked, "for-each-ref")).toBe("");
    expect(git(unchecked, "count-objects", "-v")).toBe(original);
  } finally { mock.mockRestore(); }
}), 20_000);

test("a retry that confirms a lost delivery and then fails keeps its starting base and rules", () => inProfileInstall(async root => {
  const directory = remote(root);
  const ports: FixturePorts = { directory };
  const mock = commands(ports);
  try {
    await createProfile("Trays", "en", []);
    const base = (await bindRemote(customUrl, true)).profile!.base;
    addFixtureRule("a", "machine");
    ports.afterPush = ok => { if (ok) throw Error("Lost response"); };
    expect(await syncProfile()).toMatchObject({ state: "stopped", profile: { base } });
    const accepted = git(directory, "rev-parse", PROFILE_REF);
    expect(accepted).not.toBe(base!);
    addFixtureRule("b", "machine");
    const store = roleMemoryCollection(true)!;
    const revision = store.revision(), rules = store.snapshot();
    ports.afterPush = undefined;
    ports.beforePush = async () => { ports.directory = path.join(root, "missing"); };
    expect(await syncProfile()).toMatchObject({ state: "stopped", profile: { base, dirty: true,
      lastSync: { origin: "owner", detail: "remote_unreachable" } } });
    expect(git(directory, "rev-parse", PROFILE_REF)).toBe(accepted);
    expect(store.revision()).toBe(revision);
    expect(store.snapshot()).toEqual(rules);
    ports.directory = directory;
    ports.beforePush = undefined;
    expect(await syncProfile()).toMatchObject({ state: "remote", profile: { dirty: false } });
    expect(git(directory, "rev-parse", PROFILE_REF + "^")).toBe(accepted);
  } finally { mock.mockRestore(); }
}), 30_000);
