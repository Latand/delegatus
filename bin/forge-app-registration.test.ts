import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import vm from "node:vm";
import { createGateSandbox, isolatedEnvironment } from "../scripts/local-gate";
import { checkEnvironment } from "../scripts/gate-cache";
import { keychainRequest, productionPorts, registerApp, FORGE_APP_SECRET_SERVICE } from "./forge-app-token.mjs";

const root = createGateSandbox();
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const filename = "/fixture/disposable.keychain-db";

test.each([undefined, "", "   ", null, 42, "relative.keychain"])("explicit invalid path %s refuses before any backend call", async keychainFile => {
  let calls = 0;
  const ports = productionPorts({ PATH: "/nonexistent" }, root, { platform: "darwin", keychainFile: keychainFile as string,
    credentialCommand: async () => { calls++; return { status: 0, stdout: JSON.stringify({ value: null }) }; } });
  await expect(ports.readCredential("fixture/repository")).rejects.toThrow("credential_backend_unavailable");
  await expect(ports.storeCredential("fixture/repository", "fixture")).rejects.toThrow("credential_backend_unavailable");
  expect(calls).toBe(0);
});

test.each([undefined, null, 0])("an empty opened handle %s cannot reach a backend operation", handle => {
  let calls = 0;
  const api = { exists: () => true, disableInteraction: () => 0, open: () => ({ status: 0, handle }),
    status: () => { calls++; }, create: () => { calls++; } };
  expect(keychainRequest({ operation: "write", keychain: filename }, api)).toEqual({ error: "credential_backend_unavailable" });
  expect(calls).toBe(0);
});

test.each([
  [false, -25293, "credential_store_locked"], [true, -25293, "credential_store_inaccessible"],
  [true, -25308, "credential_store_inaccessible"], [true, -128, "credential_access_denied"],
  [true, -25300, null],
])("unattended read: unlocked=%s status=%s", (unlocked, status, error) => {
  let disabled = false;
  const api = { exists: () => true, disableInteraction: () => { disabled = true; return 0; },
    open: () => ({ status: 0, handle: "fixture" }), status: () => ({ status: 0, unlocked }),
    read: () => { expect(disabled).toBe(true); return { status }; } };
  expect(keychainRequest({ operation: "read", keychain: filename }, api)).toEqual(error ? { error } : { value: null });
});

test("native writes only create; duplicates preserve the original", () => {
  let stored = "original";
  const api = { exists: () => true, disableInteraction: () => 0, open: () => ({ status: 0, handle: "fixture" }),
    status: () => ({ status: 0, unlocked: true }), create: () => ({ status: -25299 }),
    write: () => { stored = "replacement"; return { status: 0 }; } };
  expect(keychainRequest({ operation: "write", keychain: filename, value: "replacement" }, api)).toEqual({ error: "credential_exists" });
  expect(stored).toBe("original");
});

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("fixture deadline")), 5000); })]); }
  finally { clearTimeout(timer!); }
}

/** An external store may finish a request after its client dies. Execute the
 * actual bridge script against JavaScript Foundation/Security stand-ins only. */
async function nativeFixture(name: string) {
  const env = isolatedEnvironment(path.join(root, name), checkEnvironment(process.env));
  const actor = path.join(env.HOME!, "actor.mjs"), store = path.join(env.HOME!, "item");
  const calls: string[] = [], actors: ReturnType<typeof Bun.spawn>[] = [], sockets = new Set<net.Socket>();
  let finish: (() => { error?: string }) | undefined, signalHeld: () => void;
  const held = new Promise<void>(resolve => { signalHeld = resolve; });
  class Dictionary {
    values = new Map<string, unknown>();
    setObjectForKey(value: unknown, key: string) { this.values.set(key, value); }
    objectForKey(key: string) { return this.values.get(key); }
    removeObjectForKey(key: string) { this.values.delete(key); }
  }
  const unwrap = (value: unknown) => value && typeof value === "object" && "value" in value ? value.value : value;
  const mutate = (q: Dictionary, replace: boolean) => {
    const target = q.objectForKey("kSecUseKeychain") ?? (q.objectForKey("kSecMatchSearchList") as string[] | undefined)?.[0];
    if (target !== "fixture" || unwrap(q.objectForKey("kSecAttrService")) !== FORGE_APP_SECRET_SERVICE || unwrap(q.objectForKey("kSecAttrAccount")) !== "fixture/repository") return -50;
    try { fs.writeFileSync(store, String(q.objectForKey("kSecValueData")), { flag: replace ? "w" : "wx" }); return 0; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return -25299; throw error; }
  };
  const constants = ["kSecClass", "kSecClassGenericPassword", "kSecAttrService", "kSecAttrAccount", "kSecMatchSearchList", "kSecUseKeychain", "kSecValueData", "NSFileType", "NSFileTypeRegular", "NSUTF8StringEncoding"];
  const foundation = Object.assign((value: unknown) => ({ value, dataUsingEncoding: () => value }), Object.fromEntries(constants.map(key => [key, key])), {
    NSMutableDictionary: { alloc: { get init() { return new Dictionary(); } } },
    NSArray: { arrayWithObject: (value: unknown) => [value] },
    NSFileManager: { defaultManager: { attributesOfItemAtPathError: () => ({ objectForKey: () => "NSFileTypeRegular" }) } },
    SecKeychainSetUserInteractionAllowed: (allowed: boolean) => allowed ? -1 : 0,
    SecKeychainOpen: (_path: unknown, ref: unknown[]) => { ref[0] = "fixture"; return 0; },
    SecKeychainGetStatus: (_handle: unknown, ref: unknown[]) => { ref[0] = 1; return 0; },
    SecItemAdd: (q: Dictionary) => { calls.push("create"); return mutate(q, false); },
    SecItemUpdate: (q: Dictionary) => { calls.push("replace"); return mutate(q, true); },
  });
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
    let input = "";
    socket.on("data", chunk => {
      input += chunk;
      if (!input.endsWith("\n")) return;
      const { script, pause } = JSON.parse(input);
      const apply = () => {
        const output = vm.runInNewContext(script, { $: foundation, Ref: () => [],
          ObjC: { import: () => {}, unwrap, castRefToObject: unwrap } }, { timeout: 1000 }) as string;
        if (!socket.destroyed) socket.end(output);
        return JSON.parse(output) as { error?: string };
      };
      if (pause) { finish = apply; signalHeld(); } else apply();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = (server.address() as net.AddressInfo).port;
  fs.writeFileSync(actor, `import net from 'node:net';
    import {productionPorts} from ${JSON.stringify(new URL("./forge-app-token.mjs", import.meta.url).pathname)};
    const ports=productionPorts(process.env,process.cwd(),{platform:'darwin',keychainFile:'/fixture/keychain',
      credentialCommand:async(command,args,options)=>new Promise(resolve=>{
        const socket=net.connect({host:'127.0.0.1',port:${port}});let response='';
        const timer=setTimeout(()=>{socket.destroy();resolve({status:null});},options.timeout);
        socket.on('connect',()=>socket.write(JSON.stringify({script:options.input,pause:process.argv[3]==='pause'})+'\\n'));
        socket.on('data',chunk=>response+=chunk);
        socket.on('end',()=>{clearTimeout(timer);resolve({status:0,stdout:response});});
        socket.on('error',()=>{clearTimeout(timer);resolve({status:null});});
      })});
    try{await ports.storeCredential(process.argv[2]==='second'?'FIXTURE/REPOSITORY':'fixture/repository',process.argv[2]);console.log('created');}
    catch(e){console.log(e.message);process.exitCode=1;}`);
  return {
    store, calls, held: () => bounded(held), finish: () => finish!(),
    launch(id: string, pause = false) {
      const child = Bun.spawn([process.execPath, actor, id, pause ? "pause" : "run"], {
        env: { ...env, LLV_STATE_DIR: path.join(env.HOME!, id) }, stdout: "pipe", stderr: "pipe" });
      actors.push(child); return child;
    },
    async close() {
      for (const child of actors) if (child.exitCode === null) child.kill("SIGKILL");
      await bounded(Promise.all(actors.map(child => child.exited)));
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function actorResult(child: ReturnType<Awaited<ReturnType<typeof nativeFixture>>["launch"]>) {
  const [exit, output, error] = await bounded(Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]));
  return { exit, output: output.trim(), error };
}

test("concurrent processes with separate state directories have one first-registration winner", async () => {
  const f = await nativeFixture("concurrent");
  try {
    const results = await Promise.all([f.launch("first"), f.launch("second")].map(actorResult));
    expect(results.map(r => r.exit).sort()).toEqual([0, 1]);
    expect(results.map(r => r.output).sort()).toEqual(["created", "credential_exists"]);
    expect(results.map(r => r.error)).toEqual(["", ""]);
    expect(["first", "second"]).toContain(fs.readFileSync(f.store, "utf8"));
    expect(f.calls).toEqual(["create", "create"]);
  } finally { await f.close(); }
});

test.each(["kill before", "kill after", "timeout before", "timeout after"])("interrupted native insert: %s competing insertion", async mode => {
  const f = await nativeFixture(mode.replaceAll(" ", "-"));
  try {
    const old = f.launch("old", true);
    await f.held();
    expect(fs.existsSync(f.store)).toBe(false);
    if (mode.startsWith("kill")) old.kill("SIGKILL");
    const stopped = await actorResult(old);
    expect(stopped.exit).not.toBe(0);
    if (mode.startsWith("timeout")) expect(stopped.output).toBe("credential_store_unresponsive");
    expect(fs.existsSync(f.store)).toBe(false);
    const finishesFirst = mode.endsWith("before");
    if (finishesFirst) expect(f.finish().error).toBeUndefined();
    const winner = await actorResult(f.launch("winner"));
    expect(winner).toEqual({ exit: finishesFirst ? 1 : 0, output: finishesFirst ? "credential_exists" : "created", error: "" });
    if (!finishesFirst) expect(f.finish().error).toBe("credential_exists");
    const value = finishesFirst ? "old" : "winner";
    expect(fs.readFileSync(f.store, "utf8")).toBe(value);
    expect(await actorResult(f.launch("retry"))).toEqual({ exit: 1, output: "credential_exists", error: "" });
    expect(fs.readFileSync(f.store, "utf8")).toBe(value);
    expect(f.calls).toEqual(["create", "create", "create"]);
  } finally { await f.close(); }
});

test.each(["read", "write"])("native %s has bounded, private backend failures", async operation => {
  for (const [result, expected] of [
    [{ status: null, code: "ENOENT" }, "credential_backend_unavailable"],
    [{ status: null, code: "ENOTDIR" }, "credential_backend_unavailable"],
    [{ status: null }, "credential_store_unresponsive"],
    [{ status: 0, stdout: JSON.stringify({ error: "credential_access_denied" }) }, "credential_access_denied"],
    [{ status: 1, stderr: "provider detail must remain private" }, "credential_store_refused"],
  ] as const) {
    const ports = productionPorts({ PATH: "/nonexistent" }, root, { platform: "darwin", keychainFile: filename,
      credentialCommand: async (_command, args, options) => {
        expect(options.timeout).toBeGreaterThan(0); expect(options.timeout).toBeLessThanOrEqual(2000);
        expect(JSON.stringify([args, options.env])).not.toContain("opaque private material");
        return result;
      } });
    const call = operation === "read" ? ports.readCredential("fixture/repository") : ports.storeCredential("fixture/repository", "opaque private material");
    await expect(call).rejects.toThrow(expected);
  }
});

test.each([[-128, "credential_access_denied"], [-25293, "credential_store_inaccessible"], [-25294, "credential_backend_unavailable"]])("failed open %s cannot use its returned handle", (status, error) => {
  let calls = 0;
  const api = { exists: () => true, disableInteraction: () => 0, open: () => ({ status, handle: "unusable" }),
    status: () => { calls++; }, create: () => { calls++; } };
  expect(keychainRequest({ operation: "write", keychain: filename }, api)).toEqual({ error });
  expect(calls).toBe(0);
});


test("Linux automatic registration refuses before reading a credential", async () => {
  let reads = 0;
  await expect(registerApp("fixture/repository", 1, "unused", { platform: "linux",
    readCredential: async () => { reads++; throw new Error("must not read"); },
  })).rejects.toThrow("registration_macos_only");
  expect(reads).toBe(0);
});

test("Linux registration command points to manual setup without backend access", async () => {
  const env = isolatedEnvironment(path.join(root, "linux-refusal"), checkEnvironment(process.env));
  const preload = path.join(env.HOME!, "linux.ts");
  fs.writeFileSync(preload, `import {mock} from 'bun:test'; import * as child from 'node:child_process';
    Object.defineProperty(process,'platform',{value:'linux'});
    mock.module('node:child_process',()=>({...child,execFile:()=>{throw new Error('backend must not run');}}));`);
  const child = Bun.spawn([process.execPath, "--preload", preload, new URL("./forge-app-token.mjs", import.meta.url).pathname,
    "app-register", "--repository", "fixture/repository", "--app-id", "1"], {
    env, stdin: new Blob(["unused"]), stdout: "pipe", stderr: "pipe",
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(exit).toBe(1); expect(stdout).toBe("");
  expect(stderr).toContain("Automatic App registration is available on macOS only");
  expect(stderr).toContain("docs/guide/accounts-and-roles.md#manual-registration-on-linux");
  expect(fs.existsSync(path.join(env.LLV_STATE_DIR!, "forge-app-repositories.json"))).toBe(false);
});
