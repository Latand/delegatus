import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { checkEnvironment } from "../scripts/gate-cache";
import { createGateSandbox, isolatedEnvironment } from "../scripts/local-gate";
import * as helper from "./forge-app-token.mjs";
import { fakeAppConnection, CONNECT_SOURCE, CONNECT_TARGET } from "../src/lib/forge/appConnect.fixture";

const environment = { PATH: "/nonexistent", [helper.FORGE_REPOSITORIES_ENV]: CONNECT_SOURCE };
const root = createGateSandbox();
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function backend(platform = "darwin") {
  const items = new Map<string, string>();
  const calls: Array<{ command: string; args: string[]; input?: string }> = [];
  let failure: { status: number | null; code?: string; stderr?: string } | undefined;
  const itemKey = (service: string, account: string) => service === helper.FORGE_APP_SECRET_SERVICE ? account : `${service}:${account}`;
  const ports = helper.productionPorts(environment, process.env.TMPDIR!, {
    platform,
    credentialCommand: async (command: string, args: string[], options: { input?: string }) => {
      calls.push({ command, args, input: options.input });
      if (failure?.code === "ENOENT") return { stdout: "", ...failure };
      if (platform === "darwin") {
        if (command === "/usr/bin/security") return { status: 0, stdout: '"/fixture/disposable.keychain-db"' };
        if (failure) return { status: 0, stdout: JSON.stringify({ error: failure.status === 36 ? "credential_store_locked" : "credential_store_refused" }) };
        const request = JSON.parse(options.input!.split("\n")[0]!.slice("const request = ".length, -1));
        const api = { exists: () => true, disableInteraction: () => 0, open: () => ({ status: 0, handle: "disposable" }),
          status: () => ({ status: 0, unlocked: true }),
          read: (_handle: string, service: string, account: string) => ({ status: items.has(itemKey(service, account)) ? 0 : -25300, value: items.get(itemKey(service, account)) ?? null }),
          create: (_handle: string, service: string, account: string, value: string) => { const key = itemKey(service, account); if (items.has(key)) return { status: -25299 }; items.set(key, value); return { status: 0 }; },
        };
        return { status: 0, stdout: JSON.stringify(helper.keychainRequest(request, api)) };
      }

    },
  });
  return { ports, items, calls, fail(value: typeof failure) { failure = value; } };
}

test("macOS stores and reads a multiline PEM without secret arguments", async () => {
  const f = backend(), app = fakeAppConnection();
  const raw = app.items.get(CONNECT_SOURCE)!;
  await f.ports.storeCredential(CONNECT_SOURCE, raw);
  expect(await f.ports.readCredential(CONNECT_SOURCE)).toBe(raw);
  expect(JSON.parse((await f.ports.readCredential(CONNECT_SOURCE))!).pem).toBe(app.pem);
  expect(JSON.stringify(f.calls.map(c => c.args))).not.toContain(app.pem);
  expect(JSON.stringify(f.calls.map(c => c.args))).not.toContain(Buffer.from(raw).toString("hex"));
  expect(f.calls[0]).toMatchObject({ command: "/usr/bin/security", args: ["default-keychain", "-d", "user"] });
  expect(f.calls.filter(c => c.command === "/usr/bin/osascript").every(c => JSON.parse(c.input!.split("\n")[0]!.slice("const request = ".length, -1)).keychain === "/fixture/disposable.keychain-db")).toBe(true);
});

test("macOS missing backend and locked store stay distinct on read and write", async () => {
  const f = backend();
  f.fail({ status: null, code: "ENOENT" });
  await expect(f.ports.readCredential(CONNECT_SOURCE)).rejects.toThrow("credential_backend_unavailable");
  await expect(f.ports.storeCredential(CONNECT_SOURCE, "{}" )).rejects.toThrow("credential_backend_unavailable");
  f.fail({ status: 36, stderr: "Cannot create an item in a locked collection" });
  await expect(f.ports.readCredential(CONNECT_SOURCE)).rejects.toThrow("credential_store_locked");
  await expect(f.ports.storeCredential(CONNECT_SOURCE, "{}" )).rejects.toThrow("credential_store_locked");
  f.fail({ status: 2, stderr: "provider output must stay private" });
  await expect(f.ports.readCredential(CONNECT_SOURCE)).rejects.toThrow("credential_store_refused");
  await expect(f.ports.storeCredential(CONNECT_SOURCE, "{}" )).rejects.toThrow("credential_store_refused");
});

test("unsupported backend is explicit and never starts a command", async () => {
  const f = backend("win32");
  await expect(f.ports.readCredential(CONNECT_SOURCE)).rejects.toThrow("credential_backend_unavailable");
  await expect(f.ports.storeCredential(CONNECT_SOURCE, "{}" )).rejects.toThrow("credential_backend_unavailable");
  expect(f.calls).toEqual([]);
});

test("absent registration never reaches the network, including an empty source list", async () => {
  for (const sources of [[], [CONNECT_SOURCE]]) {
    const f = backend(); let requests = 0;
    await expect(helper.appConnect(CONNECT_TARGET, sources, { ...f.ports, request: async () => { requests++; } })).rejects.toThrow("app_not_registered");
    expect(requests).toBe(0);
  }
});

test.each(["credential_backend_unavailable", "credential_store_locked", "credential_store_refused", "credential_access_denied", "credential_store_inaccessible", "credential_store_unresponsive"])("%s survives discovery and all covered write paths", async code => {
  const fake = fakeAppConnection();
  const ports = { ...fake.ports, readCredential: async () => { throw new Error(code); } };
  await expect(helper.appConnect(CONNECT_TARGET, [CONNECT_SOURCE], ports)).rejects.toThrow(code);
  await expect(helper.mintInstallationToken(CONNECT_SOURCE, ports)).rejects.toThrow(code);
  const out: string[] = [], errors: string[] = [];
  const writes = { ...ports, env: { [helper.FORGE_REPOSITORIES_ENV]: CONNECT_SOURCE }, stdout: (s: string) => out.push(s), stderr: (s: string) => errors.push(s) };
  expect(await helper.gitCredential("get", `protocol=https\nhost=github.com\npath=${CONNECT_SOURCE}\n`, writes)).toBe(1);
  expect(out).toEqual(["quit=true\n"]);
  expect(errors.join("")).toContain(code);
  let executions = 0;
  expect(await helper.runGh(["pr", "create", "--repo", CONNECT_SOURCE], { ...writes, findGh: () => "gh", exec: async () => { executions++; return 0; } })).toBe(1);
  expect(executions).toBe(0);
  expect(fake.calls).toEqual([]);
});

test("macOS read retries the declaration spelling", async () => {
  const f = backend();
  f.items.set(CONNECT_SOURCE, "{}");
  expect(await f.ports.readCredential(CONNECT_SOURCE.toUpperCase())).toBe("{}");
});

test("Keychain rejects oversized input and hostile item names before spawning", async () => {
  const f = backend();
  await expect(f.ports.storeCredential(CONNECT_SOURCE, "x".repeat(65537))).rejects.toThrow("credential_too_large");
  for (const repository of ['a/b"\nquit', "a/b\n", "../.."] ) {
    await expect(f.ports.storeCredential(repository, "{}" )).rejects.toThrow("invalid_repository");
    await expect(f.ports.readCredential(repository)).rejects.toThrow("invalid_repository");
  }
  expect(f.calls).toEqual([]);
});

test("first registration proves a stored credential through the token reader", async () => {
  const fake = fakeAppConnection(), f = backend(); fake.set({ installed: true, covered: true });
  const result = await helper.registerApp(CONNECT_TARGET, 1, fake.pem, { ...fake.ports, ...f.ports, request: fake.ports.request, audit: fake.ports.audit, now: fake.ports.now,
    storeCredential: async (repository: string, raw: string) => {
      expect(fake.audit.map(r => (r as { event: string }).event)).toEqual(["mint", "revoke"]);
      await f.ports.storeCredential(repository, raw);
    } });
  expect(result.proved).toBe(true);
  expect(JSON.parse((await f.ports.readCredential(CONNECT_TARGET))!)).toEqual({ id: 1, pem: fake.pem, installation_id: fake.targetInstallation });
  expect(fake.audit.map(r => (r as { event: string }).event)).toEqual(["mint", "revoke"]);
  expect(JSON.stringify(result)).not.toContain(fake.pem);
});

test.each(["key", "id", "installation", "permissions", "store", "readback"])("first registration refuses %s before declaring success", async mode => {
  const fake = fakeAppConnection(); fake.set({ installed: true, covered: true });
  if (mode === "installation") fake.set({ covered: false });
  if (mode === "permissions") fake.set({ permissions: { metadata: "read" } });
  if (mode === "store") fake.set({ storeRefused: true });
  const ports = { ...fake.ports, platform: "darwin",
    ...(mode === "readback" ? { readCredential: async () => null } : {}) };
  await expect(helper.registerApp(CONNECT_TARGET, mode === "id" ? -1 : 1, mode === "key" ? "invalid" : fake.pem, ports)).rejects.toBeInstanceOf(Error);
  if (["key", "id", "installation", "permissions", "store"].includes(mode)) expect(fake.items.has(CONNECT_TARGET)).toBe(false);
});

test("installed registration command keeps secrets on stdin and declares only after readback", async () => {
  const app = fakeAppConnection();
  const env = isolatedEnvironment(fs.mkdtempSync(path.join(root, "registration-")), checkEnvironment(process.env));
  const preload = path.join(env.HOME!, "backend.ts"), key = path.join(env.HOME!, "throwaway.pem");
  const stored = path.join(env.HOME!, "stored.json"), argsLog = path.join(env.HOME!, "arguments.json");
  const installed = path.join(env.HOME!, "package"), installedBin = path.join(installed, "bin");
  fs.mkdirSync(installedBin, { recursive: true });
  fs.copyFileSync(new URL("./forge-app-token.mjs", import.meta.url), path.join(installedBin, "forge-app-token.mjs"));
  // Exercise the production build and the installed layout, without src/.
  const build = Bun.spawn([process.execPath, "scripts/build-mcp.ts", path.join(installed, "dist")], { env, stdout: "pipe", stderr: "pipe" });
  const [buildOut, buildErr, buildExit] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited]);
  expect({ buildExit, buildErr }).toEqual({ buildExit: 0, buildErr: "" });
  expect(buildOut).toContain("Built");
  fs.writeFileSync(key, app.pem, { mode: 0o600 });
  const fixtureModule = new URL("../src/lib/forge/appConnect.fixture.ts", import.meta.url).pathname;
  const helperModule = new URL("./forge-app-token.mjs", import.meta.url).pathname;
  fs.writeFileSync(stored, "[]");
  fs.writeFileSync(preload, `import {mock} from 'bun:test'; import fs from 'node:fs'; import {Writable} from 'node:stream';
    import {createPublicKey} from 'node:crypto'; import * as native from 'node:child_process';
    import {keychainRequest} from ${JSON.stringify(helperModule)};
    import {fakeAppConnection,CONNECT_TARGET} from ${JSON.stringify(fixtureModule)};
    Object.defineProperty(process,"platform",{value:"darwin"});
    Date.now=()=>Date.parse('2030-01-01T00:00:00Z');
    const pem=fs.readFileSync(${JSON.stringify(key)},'utf8');
    const fake=fakeAppConnection(CONNECT_TARGET,{pem,publicKey:createPublicKey(pem)}); fake.set({installed:true,covered:true});
    const calls=[], originalExecFile=native.execFile;
    const itemKey=(service,account)=>service==='delegatus-github-app'?account:service+':'+account;
    const values=new Map(JSON.parse(fs.readFileSync(${JSON.stringify(stored)},'utf8')));
    const api={exists:()=>true,disableInteraction:()=>0,open:()=>({status:0,handle:'disposable'}),status:()=>({status:0,unlocked:true}),
      read:(handle,service,account)=>({status:process.env.REGISTER_REFUSE==='readback'&&values.has(itemKey(service,account))?-25293:values.has(itemKey(service,account))?0:-25300,value:values.get(itemKey(service,account))??null}),
      create:(handle,service,account,value)=>{if(process.env.REGISTER_REFUSE==='store')return {status:-25293};if(values.has(itemKey(service,account)))return {status:-25299};values.set(itemKey(service,account),value);fs.writeFileSync(${JSON.stringify(stored)},JSON.stringify([...values]));return {status:0};}};
    mock.module('node:child_process',()=>({...native,execFile:(command,args,options,callback)=>{
      if(!['/usr/bin/security','/usr/bin/osascript'].includes(command))return originalExecFile(command,args,options,callback);
      calls.push(args);fs.writeFileSync(${JSON.stringify(argsLog)},JSON.stringify(calls));
      let input='';const stdin=new Writable({write(chunk,encoding,done){input+=chunk;done();},final(done){queueMicrotask(()=>{
        if(command==='/usr/bin/security'){callback(null,'"/fixture/disposable.keychain-db"','');return;}
        const request=JSON.parse(input.split('\\n')[0].slice('const request = '.length,-1));
        request.keychain='/fixture/disposable.keychain-db';
        callback(null,JSON.stringify(keychainRequest(request,api)),'');
      });done();}});return {stdin};}}));
    globalThis.fetch=async(url,init)=>{const target=String(url).replace('https://api.github.com/',''),token=new Headers(init.headers).get('authorization')?.replace(/^Bearer /,'');
      const answer=await fake.ports.request(init.method,target,{token,body:init.body?JSON.parse(init.body):undefined});return new Response(answer.status===204?null:JSON.stringify(answer.body),{status:answer.status});};`);
  const declaration = path.join(env.LLV_STATE_DIR!, "forge-app-repositories.json");
  for (const mode of ["store", "readback", "success", "exists"]) {
    fs.writeFileSync(stored, "[]");
    if (mode === "exists") {
      fs.writeFileSync(stored, JSON.stringify([[CONNECT_TARGET.toUpperCase(), JSON.stringify({ id: 1, pem: app.pem, installation_id: app.targetInstallation })]]));
      fs.writeFileSync(declaration, JSON.stringify([CONNECT_TARGET.toUpperCase()]));
    }
    const child = Bun.spawn([process.execPath, "--preload", preload, path.join(installedBin, "forge-app-token.mjs"),
      "app-register", "--repository", CONNECT_TARGET, "--app-id", "1"], {
      env: { ...env, REGISTER_REFUSE: mode }, stdin: new Blob([app.pem]), stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ mode, exit, stderr }).toMatchObject({ mode, exit: mode === "success" ? 0 : 1 });
    expect(stdout + stderr + fs.readFileSync(argsLog, "utf8")).not.toContain(app.pem);
    expect(fs.existsSync(declaration)).toBe(["success", "exists"].includes(mode));
    if (mode === "exists") expect(stderr).toContain("credential_exists");
    if (mode === "success") expect(JSON.parse(fs.readFileSync(declaration, "utf8")).map((name: string) => name.toLowerCase())).toEqual([CONNECT_TARGET]);
  }
});

test("an unregistered Mac token request names the first-registration recovery", async () => {
  const f = backend();
  await expect(helper.mintInstallationToken(CONNECT_TARGET, f.ports)).rejects.toThrow("app_not_registered");
});
