import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { children, cleanTerminalEnv, install, readRecord, registerSelfUpdateCleanup, release, roots, served, socketAnswers, start, until } from "./__fixtures__/cli-self-update";

/* The local state copies a printed terminal command makes sure of before it
   switches a release, driven through the real launcher. */

registerSelfUpdateCleanup();

/* The shown command can wait for hours. Its copies are judged when it runs:
   the candidate notes which copies exist the moment it is started. */
async function waitingTerminalUpdate(layout: "checkout" | "standalone") {
  const { Database } = await import("bun:sqlite");
  const { installAction } = await import("../src/lib/selfUpdate/actions");
  const { ApplyController } = await import("../src/lib/selfUpdate/apply");
  const fixture = install();
  const running = await start(fixture);
  const before = await until(() => { const r = readRecord(fixture.state); return r.web.state === "healthy" && r.runtimeHost.state === "healthy" ? r : null; });
  const candidate = release(fixture, "terminal-waiting");
  const bundle = await Bun.build({ entrypoints: [path.resolve("src/lib/stateBackup.worker.ts")], target: "bun", external: ["next/*", "sharp"] });
  if (!bundle.success) throw new Error("The copy worker did not compile");
  const worker = path.join(candidate.dir, layout === "checkout" ? "" : "dist/standalone", ".next/server/state-backup-worker.js");
  mkdirSync(path.dirname(worker), { recursive: true });
  writeFileSync(worker, await bundle.outputs[0]!.text());
  // Bun.build does not split, so the lazy parts of the worker load their packages at once.
  for (const name of ["next", "sharp"]) symlinkSync(path.resolve("node_modules", name), path.join(candidate.dir, "node_modules", name), "dir");
  const backups = path.join(fixture.state, "backups", "sqlite");
  const started = path.join(fixture.root, "copies-at-start.json");
  const entry = path.join(candidate.dir, "bin", "cli.mjs");
  writeFileSync(entry, `if (!process.argv.includes("--version")) { const fs = await import("node:fs"); fs.writeFileSync(${JSON.stringify(started)}, JSON.stringify(fs.readdirSync(${JSON.stringify(backups)}).sort())); }\n`
    + readFileSync(entry, "utf8").replace(/^#![^\n]*\n/, ""));
  const stores = ["agent-registry.sqlite", "state.sqlite"];
  mkdirSync(backups, { recursive: true });
  const stamp = new Date(Date.now() - 6 * 60 * 60_000).toISOString().replace(/[:.]/g, "-");
  const stale = stores.map(name => `${path.basename(name, ".sqlite")}-${stamp}.sqlite`);
  for (const [index, name] of stores.entries()) {
    const db = new Database(path.join(fixture.state, name), { create: true });
    try { db.exec("CREATE TABLE IF NOT EXISTS fixture(id)"); } finally { db.close(); }
    copyFileSync(path.join(fixture.state, name), path.join(backups, stale[index]!));
  }
  const directory = path.dirname(before.requestFile);
  const apply = new ApplyController(directory);
  apply.begin(before as never, candidate.sha, "operator"); apply.patch({ state: "ready" });
  writeFileSync(before.releasePointer, JSON.stringify({ ...candidate, checkoutHead: fixture.first }));
  const action = await installAction({ mode: "checkout", reason: null, record: { ...before, launcher: { ...before.launcher, relaunch: undefined } } } as never,
    { cgroup: () => "", ready: () => true, argv: () => [], env: { ...fixture.env, PORT: String(running.port), HOSTNAME: "127.0.0.1" } });
  expect(action?.id).toBe("restart-terminal");
  return { fixture, running, before, candidate, directory, stale, started,
    copies: () => readdirSync(backups).filter(name => name.endsWith(".sqlite")).sort(),
    stop: async () => { const closed = new Promise(resolve => running.child.once("exit", resolve)); running.child.kill("SIGTERM"); await closed; },
    run: async () => {
      const child = spawn("sh", ["-c", `exec ${action!.command!}`], { cwd: fixture.checkout, env: cleanTerminalEnv(fixture), stdio: ["ignore", "ignore", "pipe"] }); children.add(child);
      let output = ""; child.stderr!.on("data", bytes => { output += bytes; });
      const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
      readRecord(fixture.state); // the launcher it left running belongs to this test's cleanup
      return { code, output };
    } };
}

test.each(["checkout", "standalone"] as const)("a terminal command that waited past the hour copies both stores before the new release starts (%s worker)", async layout => {
  const update = await waitingTerminalUpdate(layout);
  await update.stop();
  const result = await update.run();
  expect(result.code, result.output).toBe(0);
  expect(await served(update.running.port)).toBe(update.candidate.dir);
  const atStart = JSON.parse(readFileSync(update.started, "utf8")) as string[];
  expect(atStart).toHaveLength(4);
  expect(atStart).toEqual(expect.arrayContaining(update.stale));
  expect(update.copies()).toEqual(atStart);
}, 60_000);

test("a terminal command run while the prior launcher serves takes the copies, and the next run adds none", async () => {
  const update = await waitingTerminalUpdate("checkout");
  const early = await update.run();
  expect(early.code).toBe(1);
  expect(early.output).toContain("A live launcher already supervises this installation. Stop it, then run this command again.");
  const taken = update.copies();
  expect(taken).toHaveLength(4);
  /* The waiting update is untouched and the prior release still answers. */
  expect(await served(update.running.port)).toBe(update.fixture.checkout);
  expect(JSON.parse(readFileSync(path.join(update.directory, "apply.json"), "utf8")).state).toBe("ready");
  await update.stop();
  const result = await update.run();
  expect(result.code, result.output).toBe(0);
  expect(await served(update.running.port)).toBe(update.candidate.dir);
  expect(JSON.parse(readFileSync(update.started, "utf8"))).toEqual(taken);
}, 60_000);

test("a terminal command whose copies cannot be made starts the prior release and says why", async () => {
  const update = await waitingTerminalUpdate("checkout");
  writeFileSync(path.join(update.fixture.state, "agent-registry.sqlite"), Buffer.alloc(8192));
  await update.stop();
  const result = await update.run();
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("the release was not switched: the copy of agent-registry.sqlite failed");
  expect(result.output).toContain("the verified prior release is serving");
  expect(existsSync(update.started)).toBe(false);
  expect(existsSync(update.before.releasePointer)).toBe(false);
  expect(await served(update.running.port)).toBe(update.fixture.checkout);
  const { ApplyController } = await import("../src/lib/selfUpdate/apply");
  const after = readRecord(update.fixture.state);
  const settled = new ApplyController(update.directory);
  expect(settled.observe(after as never, await socketAnswers(after.socket))).toBe("failed");
  expect(settled.current).toMatchObject({ state: "failed", rolledBack: true, detail: expect.stringContaining("agent-registry.sqlite") });
}, 60_000);

test("a terminal command refuses the switch when the copy worker is missing, silent or stuck", async () => {
  const { stateCopyRefusal } = await import("./launcher-relaunch.mjs");
  const root = mkdtempSync(path.join(process.env.TMPDIR!, "llv-terminal-copy-")); roots.push(root);
  const state = path.join(root, "state"), next = path.join(root, "release");
  mkdirSync(state); mkdirSync(path.join(next, ".next", "server"), { recursive: true });
  /* An installation without either store has nothing to copy. */
  expect(stateCopyRefusal(next, state)).toBeNull();
  writeFileSync(path.join(state, "state.sqlite"), "");
  expect(stateCopyRefusal(next, state)).toContain("the release has no copy worker");
  const worker = path.join(next, ".next", "server", "state-backup-worker.js");
  for (const [body, reason] of [
    ["process.exit(3);", "exited with 3"],
    ["", "gave no answer"],
    ["console.log('{}');", "gave no answer"],
    [`console.log(JSON.stringify({ outcomes: [], copyFailure: "1 bytes are free" }));`, "1 bytes are free"],
    ["setInterval(() => {}, 1000);", "did not finish within"],
    ["console.log(JSON.stringify({ outcomes: [] }));", null],
  ] as const) {
    writeFileSync(worker, body);
    const refusal = stateCopyRefusal(next, state, reason === "did not finish within" ? 1_000 : 20_000);
    if (reason === null) expect(refusal).toBeNull(); else expect(refusal).toContain(reason);
  }
}, 60_000);
