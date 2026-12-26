import { afterEach, expect, test } from "bun:test";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";
import { deriveRepositorySetup } from "./cloudEnvironmentSetup";
import { readCloudEnvironmentBindings, setCloudEnvironmentOverride } from "./codexCloudEnvironments";
import { configurationId } from "@/lib/pipelines/cloudEnvironmentClient";
import { setCodexCloudEnvironmentId } from "./settings";

const { fixture, restart, cleanup } = cloudEnvironmentTestContext();
afterEach(cleanup);

test("a long operator setup with an empty pending draft is preserved across restart", async () => {
  const installScript = "# operator setup\n" + "# kept\n".repeat(10000) + "echo operator-setup\n";
  expect(installScript.length).toBe(70037);
  const f = fixture({ installScript, draftInstallScript: "" });
  const result = await f.prepare();
  const active = f.backend.configs.get("asenvcfg_account-a")!;
  expect(active.install_script).toBe(installScript);
  expect(active.draft).toMatchObject({ install_script: "" });
  expect(result).toMatchObject({ state: "unavailable", reason: expect.stringContaining("setup_script_unavailable") });
  expect(readCloudEnvironmentBindings(f.input.project).bindings[0]).toMatchObject({
    state: "unavailable", code: "setup_script_unavailable", reason: expect.stringContaining("could not be read safely"),
  });
  expect(await restart(f)).toEqual(result);
  expect((await restart(f, "read-binding")).rows[0].code).toBe("setup_script_unavailable");
  f.advance(15 * 60_000);
  expect(await restart(f)).toEqual(result);
  expect(active.install_script).toBe(installScript);
  expect(active.draft).toMatchObject({ install_script: "" });
  expect(f.backend.calls.some(call => ["POST", "PATCH"].includes(call.method))).toBe(false);
});

test("a concatenated quoted heredoc delimiter cannot declare a toolchain or contact the provider", async () => {
  const Dockerfile = "FROM ubuntu:24.04\nCOPY <<'DOC'END /example.txt\nDOC\nFROM node:22.16.0\nDOCEND\n";
  const f = fixture({ create: true, setupFiles: { Dockerfile } });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("no exact") });
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("no exact") });
  expect(f.backend.calls).toHaveLength(0);
});

for (const location of ["active", "draft", "draft reread"] as const)
  for (const invalid of [undefined, null, 42, "# kept\n".repeat(10000)])
    test(`${location} refuses an unreadable installScript (${typeof invalid}) without mutation`, async () => {
      const f = fixture({ installScript: location === "active" ? "echo operator-setup\n" : "", draftInstallScript: "" });
      const fetch = f.backend.dependencies.fetch;
      let draftReads = 0;
      f.backend.dependencies.fetch = async (url, init) => {
        const response = await fetch(url, init);
        const pathname = new URL(url).pathname;
        const draft = pathname.endsWith("/drafts/draft-fixture");
        if (draft) draftReads++;
        const corrupt = location === "active" ? pathname === "/v1/environment-configs/asenvcfg_account-a"
          : draft && (location === "draft" || draftReads === 2);
        if (!corrupt) return response;
        const value = await response.json();
        const target = location === "active" ? value : value.draft;
        if (invalid === undefined) delete target.install_script;
        else target.install_script = invalid;
        return Response.json(value);
      };
      const result = await f.prepare();
      expect(result).toMatchObject({ state: "unavailable", reason: expect.stringContaining("setup_script_unavailable") });
      expect(await restart(f)).toEqual(result);
      const shape = invalid === undefined ? "absent" : invalid === null ? "null" : typeof invalid === "number" ? "not text" : "over 64 KiB";
      expect((await restart(f, "read-binding")).rows[0]).toMatchObject({ code: "setup_script_unavailable",
        reason: expect.stringContaining(`the ${location === "active" ? "active" : "draft"} installScript was ${shape}`) });
      const config = f.backend.configs.get("asenvcfg_account-a")!;
      expect(config.install_script).toBe(location === "active" ? "echo operator-setup\n" : "");
      expect(config.draft).toMatchObject({ install_script: "" });
      expect(f.backend.calls.some(call => ["POST", "PATCH"].includes(call.method))).toBe(false);
    });

test("creation sends the derived setup and approves its exact draft", async () => {
  const f = fixture({ create: true, setupFiles: { Dockerfile: "FROM node:22.16.0\nRUN npm install -g bun@1.4.0\n", "bun.lock": "" } });
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  const create = f.backend.calls.find(call => call.path === "/v1/environment-configs" && call.method === "POST")!;
  expect(create.body.install_script).toContain("bun install --frozen-lockfile");
  expect(create.body.install_script).toContain("v22.16.0");
  expect(f.backend.calls.some(call => call.path.endsWith("approve/complete"))).toBe(true);
});

test("a polyglot repository's creation and approval carry its Rust, Python, package and nested installs", async () => {
  const setupFiles = { "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\n', ".python-version": "3.14\n", ".delegatus/apt-packages": "postgresql-client\n",
    ".bun-version": "1.4.0", "web/bun.lock": "" };
  const f = fixture({ create: true, setupFiles });
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  const script = String(f.backend.calls.find(call => call.path === "/v1/environment-configs" && call.method === "POST")!.body.install_script);
  for (const part of ["--default-toolchain 1.85.0", "python install 3.14", "postgresql-client", '(cd "web" && bun install --frozen-lockfile)']) expect(script).toContain(part);
  expect(f.backend.calls.filter(call => call.path.endsWith("approve/complete"))).toHaveLength(1);
});

test("an intact generated script from before a toolchain was declared is repaired in place", async () => {
  const bunOnly = deriveRepositorySetup({ ".bun-version": "1.4.0" }).installScript;
  const setupFiles = { ".bun-version": "1.4.0", "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\n' };
  const f = fixture({ installScript: bunOnly, setupFiles });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-a" });
  expect(String(f.backend.configs.get("asenvcfg_account-a")!.install_script)).toContain("--default-toolchain 1.85.0");
  expect(f.backend.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
});

test("a completion refusal after promotion publishes readiness without another approval", async () => {
  const setupFiles = { ".bun-version": "1.4.0", "bun.lock": "" };
  const f = fixture({ create: true, setupFiles });
  const configId = "asenvcfg_account-a";
  const fetch = f.backend.dependencies.fetch;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (!new URL(url).pathname.endsWith("/approve/complete") || !response.ok) return response;
    await response.body?.cancel();
    const config = f.backend.configs.get(configId)!;
    delete config.draft;
    delete config.environment_id;
    return Response.json({}, { status: 400 });
  };

  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: configId });
  expect(f.backend.configs.get(configId)).toMatchObject({
    version_revision: 2, install_script: deriveRepositorySetup(setupFiles).installScript,
  });
  expect(f.backend.configs.get(configId)!.draft).toBeUndefined();
  expect(await restart(f)).toMatchObject({ state: "ready", environmentId: configId });
  expect(f.backend.calls.filter(call => call.path.endsWith("/approve/begin"))).toHaveLength(1);
  expect(f.backend.calls.filter(call => call.path.endsWith("/approve/complete"))).toHaveLength(1);
});

for (const missing of ["ready revision", "requested script", "matching repository", "readable configuration"] as const)
  test(`a completion refusal without a ${missing} retains the approval retry`, async () => {
    const f = fixture(missing === "requested script" ? { installScript: "" } : { create: true });
    const fetch = f.backend.dependencies.fetch;
    let refused = false;
    f.backend.dependencies.fetch = async (url, init) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/approve/complete")) {
        refused = true;
        return Response.json({}, { status: 400 });
      }
      if (refused && pathname === "/v1/environment-configs/asenvcfg_account-a") {
        if (missing === "readable configuration") return Response.json({}, { status: 404 });
        if (missing === "matching repository") {
          const response = await fetch(url, init);
          const config = await response.json();
          return Response.json({ ...config, latest_ready_version_id: config.version_id,
            repositories: [{ repository_id: "repo-other", ref: "main" }] });
        }
      }
      return fetch(url, init);
    };

    const retryAt = f.input.now() + 2000;
    const result = await f.prepare();
    expect(result).toMatchObject({ state: "unavailable", reason: expect.stringContaining("setup_uncertain") });
    expect(readCloudEnvironmentBindings(f.input.project).bindings[0]).toMatchObject({
      state: "unavailable", code: "setup_uncertain", retries: 1, retryAt,
    });
    const callCount = f.backend.calls.length;
    expect(await f.prepare()).toEqual(result);
    expect(f.backend.calls).toHaveLength(callCount);
    f.advance(2000);
    expect(await restart(f)).toMatchObject({ state: "ready" });
    expect(f.backend.calls.filter(call => call.path.endsWith("/approve/begin"))).toHaveLength(1);
    const completions = f.backend.calls.filter(call => call.path.endsWith("/approve/complete"));
    expect(completions).toHaveLength(1);
    expect(completions[0]!.body.operation_id).toBe("operation-fixture-0");
  });

test("an existing ready environment with no setup is repaired through one draft and approval", async () => {
  const f = fixture({ installScript: "" });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-a" });
  const patches = f.backend.calls.filter(call => call.method === "PATCH");
  expect(patches).toHaveLength(1);
  expect(patches[0]!.body).toMatchObject({ expected_revision: 1, base_version_id: "version-two", install_script: expect.stringContaining("bun install --frozen-lockfile") });
  expect(f.backend.calls.filter(call => call.path.endsWith("approve/begin"))[0]!.body.expected_revision).toBe(2);
  expect(f.backend.calls.some(call => call.path === "/v1/environment-configs" && call.method === "POST")).toBe(false);
  expect(await restart(f)).toMatchObject({ state: "ready" });
  expect(f.backend.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
});

test("an explicit selection with missing setup stays authoritative and names its missing steps", async () => {
  const f = fixture({ installScript: "" });
  expect(setCodexCloudEnvironmentId(f.input.project, "asenvcfg_account-a")).toBe(true);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Selected environment requires setup: Bun 1.4.0") });
  expect(f.backend.calls.some(call => ["POST", "PATCH"].includes(call.method))).toBe(false);
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("bun install --frozen-lockfile") });
});

const operatorScripts = { "hand-written setup": "echo operator-setup\n", "edited generated setup": deriveRepositorySetup({ ".bun-version": "1.3.3" }).installScript + "echo operator-edit\n" };
for (const [kind, installScript] of Object.entries(operatorScripts))
  test(`${kind} is preserved with the missing steps`, async () => {
    const f = fixture({ installScript });
    expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Required setup: Bun 1.4.0") });
    expect(f.backend.configs.get("asenvcfg_account-a")!.install_script).toBe(installScript);
    expect(f.backend.calls.some(call => ["POST", "PATCH"].includes(call.method))).toBe(false);
    const row = (await restart(f, "read-binding")).rows[0];
    expect(row).toMatchObject({ state: "unavailable", reason: expect.stringContaining("bun install --frozen-lockfile") });
  });

test("an older generated setup is updated while start skill and network policy survive", async () => {
  const f = fixture({ installScript: deriveRepositorySetup({ ".bun-version": "1.3.3" }).installScript });
  await f.backend.dependencies.fetch("https://codex-cloud-backend.chatgpt.com/v1/environment-configs/asenvcfg_account-a", { method: "GET", headers: { "ChatGPT-Account-Id": "account-a" } });
  const config = f.backend.configs.get("asenvcfg_account-a")!;
  config.start_skill = "echo project-start"; config.network_policy = { type: "disabled" };
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(config).toMatchObject({ start_skill: "echo project-start", network_policy: { type: "disabled" }, install_script: expect.stringContaining('= "1.4.0"') });
});

test("missing pins retain a specific readiness reason across restart without provider effects", async () => {
  const f = fixture({ setupFiles: { "package.json": '{"engines":{"bun":">=1.4.0"}}', "bun.lock": "" } });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: "Repository declares no exact Bun version pin" });
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: "Repository declares no exact Bun version pin" });
  expect(f.backend.calls).toHaveLength(0);
  expect(readCloudEnvironmentBindings(f.input.project).bindings[0]!.reason).toBe("Repository declares no exact Bun version pin");
});

test("failed installation never publishes readiness and its reason survives restart", async () => {
  const f = fixture({ installScript: "", failedApprovals: 1 });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("approval_failed") });
  expect(f.backend.calls.some(call => call.path.endsWith("approve/complete"))).toBe(false);
  expect(readCloudEnvironmentBindings(f.input.project).bindings[0]!.state).toBe("unavailable");
});

for (const lost of ["/drafts", "/drafts/draft-fixture", "/drafts/draft-fixture/approve/begin", "/drafts/draft-fixture/approve/complete"])
  test(`repair resumes after a lost response to ${lost}`, async () => {
    const f = fixture({ installScript: "" });
    await restart(f, `/v1/environment-configs/asenvcfg_account-a${lost}`);
    expect(await restart(f)).toMatchObject({ state: "ready" });
    expect(f.backend.calls.filter(call => call.method === "POST" && call.path.endsWith("/drafts"))).toHaveLength(1);
    expect(f.backend.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
  });

test("pending repair keeps one operation across process restarts", async () => {
  const f = fixture({ installScript: "", pending: true });
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  f.advance(2001);
  expect(await restart(f)).toMatchObject({ state: "pending" });
  expect(f.backend.calls.filter(call => call.path.endsWith("approve/begin"))).toHaveLength(1);
  expect(f.backend.calls.filter(call => call.method === "PATCH")).toHaveLength(1);
});

test("a hand-written draft discovered during repair is preserved with its missing steps", async () => {
  const f = fixture({ installScript: "" }), original = f.backend.dependencies.fetch;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await original(url, init);
    if (init.method === "POST" && new URL(url).pathname.endsWith("/drafts")) {
      const draft = f.backend.configs.get("asenvcfg_account-a")!.draft as Record<string, unknown>;
      draft.install_script = "echo operator-draft\n"; draft.revision = 2;
    }
    return response;
  };
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Required setup: Bun 1.4.0") });
  expect(f.backend.calls.some(call => call.method === "PATCH" || call.path.endsWith("approve/begin"))).toBe(false);
  expect(await restart(f)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Operator draft installScript preserved") });
});

test("an existing hand-written draft blocks repair before creating or approving another draft", async () => {
  const originalScript = "echo operator-owned setup\n";
  const f = fixture({ installScript: "", draftInstallScript: originalScript });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Required setup: Bun 1.4.0") });
  const config = f.backend.configs.get("asenvcfg_account-a")!;
  expect((config.draft as Record<string, unknown>).install_script).toBe(originalScript);
  expect(f.backend.calls.filter(call => call.method === "POST" && call.path.endsWith("/drafts"))).toHaveLength(0);
  expect(f.backend.calls.some(call => call.method === "PATCH" || call.path.endsWith("/approve/begin")
    || call.path.endsWith("/approve/complete"))).toBe(false);
  expect(readCloudEnvironmentBindings(f.input.project).bindings[0]!.reason).toContain("Operator draft installScript preserved");
});

test("a concurrent operator draft edit refuses the expected revision before approval", async () => {
  const f = fixture({ installScript: "" }), original = f.backend.dependencies.fetch;
  let edited = false;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await original(url, init);
    if (!edited && init.method === "GET" && new URL(url).pathname.endsWith("/drafts/draft-fixture")) {
      edited = true;
      const draft = f.backend.configs.get("asenvcfg_account-a")!.draft as Record<string, unknown>;
      draft.install_script = "echo concurrent-operator-edit\n"; draft.revision = 2;
    }
    return response;
  };
  expect(await f.prepare()).toMatchObject({ state: "unavailable" });
  expect((f.backend.configs.get("asenvcfg_account-a")!.draft as Record<string, unknown>).install_script).toBe("echo concurrent-operator-edit\n");
  expect(f.backend.calls.some(call => call.path.endsWith("approve/begin"))).toBe(false);
});

for (const boundary of ["snapshot", "patch"]) test(`authority withdrawn after the ${boundary} prevents approval`, async () => {
  const f = fixture({ installScript: "" });
  const withdraw = () => setCloudEnvironmentOverride({ project: f.input.project, accountId: f.input.account.accountId,
    environmentId: "asenvcfg_manual", expectedRevision: 0, actor: "operator", assertCurrent: () => {} });
  if (boundary === "snapshot") {
    const read = f.backend.dependencies.repositorySetup!;
    f.backend.dependencies.repositorySetup = async (...args) => { const files = await read(...args); await withdraw(); return files; };
  } else {
    const original = f.backend.dependencies.fetch;
    f.backend.dependencies.fetch = async (url, init) => { const response = await original(url, init); if (init.method === "PATCH") await withdraw(); return response; };
  }
  await expect(f.prepare()).rejects.toThrow("preparation_superseded");
  expect(f.backend.calls.some(call => call.path.endsWith("approve/begin"))).toBe(false);
  if (boundary === "snapshot") expect(f.backend.calls).toHaveLength(0);
});

const configPath = "/v1/environment-configs/asenvcfg_account-a";
/** Rewrite the provider's reply for the one configuration, leaving every other request alone. */
function reshape(f: ReturnType<typeof fixture>, change: (value: Record<string, unknown>) => void) {
  const fetch = f.backend.dependencies.fetch;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(url).pathname !== configPath || init.method !== "GET") return response;
    const value = await response.json() as Record<string, unknown>;
    change(value);
    return Response.json(value);
  };
}

test("Delegatus's own setup is read back from the version object a reply nests", async () => {
  const f = fixture();
  reshape(f, value => { value.version = { id: value.version_id, install_script: value.install_script }; delete value.install_script; });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-a" });
  expect(f.backend.calls.some(call => ["POST", "PATCH"].includes(call.method))).toBe(false);
});

test("a nested script of another version is never read as the active one", async () => {
  const f = fixture();
  reshape(f, value => { value.latest_version = { id: "version-other", install_script: value.install_script }; delete value.install_script; });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("the active installScript was absent") });
  expect(f.backend.calls.some(call => ["POST", "PATCH"].includes(call.method))).toBe(false);
});

test("an approved version with a null script and no nested script stays unreadable without mutation", async () => {
  const f = fixture();
  reshape(f, value => { value.install_script = null; value.version = { id: value.version_id }; });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("the active installScript was null") });
  expect(f.backend.calls.some(call => ["POST", "PATCH"].includes(call.method))).toBe(false);
});

/** Delegatus created this environment and reads it back before its first approval. */
for (const missing of ["null", "absent"] as const) test(`a just-created environment whose unapproved version reports a ${missing} script is read back and approved`, async () => {
  const f = fixture({ create: true });
  let approved = false;
  const fetch = f.backend.dependencies.fetch;
  f.backend.dependencies.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(url).pathname.endsWith("/approve/complete")) approved = true;
    if (approved || new URL(url).pathname !== configPath || init.method !== "GET") return response;
    const value = await response.json() as Record<string, unknown>;
    if (missing === "null") value.install_script = null; else delete value.install_script;
    return Response.json(value);
  };
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-a" });
  expect(f.backend.calls.filter(call => call.method === "POST" && call.path === "/v1/environment-configs")).toHaveLength(1);
  expect(f.backend.calls.some(call => call.path.endsWith("/approve/begin"))).toBe(true);
});

test("a just-created environment with a hand-written draft stays preserved when its version script is null", async () => {
  const f = fixture({ create: true, draftInstallScript: "echo operator-draft\n" });
  reshape(f, value => { value.install_script = null; });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Operator draft installScript preserved") });
  expect(f.backend.calls.some(call => call.method === "PATCH" || call.path.endsWith("/approve/begin"))).toBe(false);
});

/** A catalog entry the provider lists whose own reply carries `script`. */
function foreignEntry(f: ReturnType<typeof fixture>, id: string, script: unknown) {
  expect(configurationId(id)).toBe(true);
  const fetch = f.backend.dependencies.fetch;
  f.backend.dependencies.fetch = async (url, init) => {
    const target = new URL(url);
    if (target.pathname === `/v1/environment-configs/${id}`) return Response.json({ id, repositories: [{ repository_id: "repo-fixture", ref: "main" }],
      version_id: "version-two", version_revision: 2, latest_ready_version_id: "version-two", share_settings: "private", install_script: script });
    const response = await fetch(url, init);
    if (target.pathname !== "/v1/environment-configs" || init.method !== "GET") return response;
    const value = await response.json() as { data: unknown[] };
    return Response.json({ ...value, data: [{ id, repositories: [{ repository_id: "repo-fixture", ref: "main" }], share_settings: "private" }, ...value.data] });
  };
}

test("an unreadable catalog entry does not hide Delegatus's own environment", async () => {
  const f = fixture();
  foreignEntry(f, "asenvcfg_aaa-unreadable", 42);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId: "asenvcfg_account-a" });
});

test("an unreadable catalog entry beside no readable match stops creation instead of adding an environment", async () => {
  const f = fixture({ create: true });
  foreignEntry(f, "asenvcfg_aaa-unreadable", 42);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("the active installScript was not text") });
  expect(f.backend.calls.some(call => call.method === "POST")).toBe(false);
});
