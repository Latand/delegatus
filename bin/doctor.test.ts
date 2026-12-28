import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, copyFile, symlink, chmod } from "node:fs/promises";
import { spawn } from "node:child_process";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { agentBinaryCandidates, findAgentBinary } from "./agent-binaries.mjs";
import { doctorHost, doctorWhisperPython, runDoctor } from "./doctor.mjs";
import { formatDoctor, runDoctorCommand } from "./doctor-command.mjs";
import { CAPABILITY_IDS, WSL_CAPABILITY_IDS, type CapabilityId, type CapabilityReport, type DoctorHost, type Inspection } from "../src/lib/doctor/contracts";

const NOW = Date.UTC(2026, 9, 21, 12);

function fakeHost(platform: NodeJS.Platform = "linux") {
  const home = path.resolve("fixture-home");
  const entries = new Map<string, Inspection>();
  const inspected: string[] = [];
  const host: DoctorHost = {
    home, platform, arch: "arm64", env: { PATH: path.join(home, "commands") }, now: () => NOW,
    inspect: async file => { inspected.push(file); return entries.get(file) ?? "absent"; },
    viewer: async () => "reachable",
    loginService: async () => ["available", "SERVICE_RUNNING"],
  };
  for (const engine of ["claude", "codex"] as const) {
    entries.set(agentBinaryCandidates(engine, { home, platform, envPath: host.env.PATH })[0], "present");
    entries.set(path.join(home, `.${engine}`, engine === "claude" ? "projects" : "sessions"), "present");
  }
  entries.set(path.join(home, ".codex", "auth.json"), "present");
  entries.set(path.join(home, ".cache", "delegatus"), "present");
  entries.set(path.join(home, ".cache", "delegatus", "whisper-venv"), "present");
  entries.set(path.join(home, ".cache", "delegatus", "whisper-venv", "bin", "python"), "present");
  return { host, entries, inspected };
}

function capability(report: CapabilityReport, id: CapabilityId) {
  return report.capabilities.find(row => row.id === id)!;
}

// Start the report clock only after the child has imported the module and is
// waiting for admission. The parent bounds both delivery and process exit.
function watchDoctorChild(modulePath: string) {
  const program = `
    import { runDoctor as candidate } from ${JSON.stringify(pathToFileURL(modulePath).href)};
    let release, rejectViewer;
    const inspected = [];
    const pending = new Promise(resolve => { release = resolve; });
    const host = {
      home: process.cwd(), platform: process.platform, arch: process.arch,
      env: { PATH: "" }, now: () => Date.UTC(2026, 9, 21, 12),
      inspect: async file => { inspected.push(file); return pending; },
      viewer: () => new Promise((_, reject) => { rejectViewer = reject; }),
      loginService: () => pending,
    };
    process.stdout.write("ready\\n");
    for await (const chunk of process.stdin) { if (chunk.length) break; }
    const report = await candidate({ host });
    const count = inspected.length;
    release("absent");
    rejectViewer(new Error("synthetic private detail"));
    await new Promise(resolve => setImmediate(resolve));
    process.stdout.write(JSON.stringify({ report, count, after: inspected.length }) + "\\n");
  `;
  const child = spawn(process.execPath, ["--eval", program], { stdio: ["pipe", "pipe", "pipe"] });
  return new Promise<{ report: CapabilityReport; count: number; after: number; elapsed: number }>((resolve, reject) => {
    let output = "", stderr = "", started = 0;
    let expired: string | undefined;
    let timer = setTimeout(() => { expired = "child readiness watchdog"; child.kill("SIGKILL"); }, 10_000);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdout.on("data", chunk => {
      output += chunk;
      if (!started && output.startsWith("ready\n")) {
        started = performance.now();
        clearTimeout(timer);
        // 1.5 s production deadline plus 1 s scheduling/delivery allowance.
        // This deliberately refuses the six-second failure control below.
        timer = setTimeout(() => { expired = "report and exit watchdog"; child.kill("SIGKILL"); }, 2500);
        child.stdin.end("go");
      }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (expired) { reject(new Error(expired)); return; }
      if (code !== 0 || signal || stderr || !started) { reject(new Error("doctor child failed")); return; }
      try { resolve({ ...JSON.parse(output.slice("ready\n".length)), elapsed: performance.now() - started }); }
      catch (error) { reject(error); }
    });
  });
}

describe("read-only diagnostics registry", () => {
  test("login service status is included without blocking the optional capability", async () => {
    const { host } = fakeHost();
    Object.assign(host, { loginService: async () => ["available", "SERVICE_RUNNING"] });
    const report = await runDoctor({ host });
    expect(report.capabilities.find(row => String(row.id) === "service.login")).toMatchObject({ state: "available", reason: "SERVICE_RUNNING" });
    expect(formatDoctor(report, "en")).toContain("Installed, enabled and running.");
    expect(formatDoctor(report, "uk")).toContain("Запуск під час входу");
  });
  for (const platform of ["linux", "darwin"] as const) test(`${platform} presence report is versioned, ordered and conservative`, async () => {
    const { host } = fakeHost(platform);
    const report = await runDoctor({ host });
    expect(report.schemaVersion).toBe(1);
    expect(report.generatedAt).toBe("2026-10-21T12:00:00.000Z");
    expect(report.platform).toEqual({ os: platform, arch: "arm64" });
    expect(report.capabilities.map(row => row.id)).toEqual([...CAPABILITY_IDS]);
    for (const row of report.capabilities) {
      expect(row.state).toBe(row.id === "transcription.local" ? "degraded" : "available");
      expect(row.reason).toBe(row.id === "transcription.local" ? "WHISPER_RUNTIME_UNCHECKED" : row.id === "service.login" ? "SERVICE_RUNNING" : null);
      expect(row.durationMs).toBe(0);
      expect(row.timedOut).toBe(false);
    }
    expect(JSON.stringify(report)).not.toContain(host.home);
  });

  test("WSL doctor checks linger and the Windows task without changing either, and gives both fixes", async () => {
    const { host } = fakeHost();
    host.env.WSL_DISTRO_NAME = "Ubuntu Dev";
    let linger = "no";
    let taskStatus = "absent";
    const calls: string[] = [];
    host.wslService = { uid: 501, run: async (command, args) => {
      calls.push(command);
      if (command === "loginctl") {
        expect(args).toEqual(["--no-ask-password", "show-user", "501", "--property=Linger", "--value"]);
        return { code: 0, stdout: linger, stderr: "" };
      }
      expect(command).toBe("powershell.exe");
      const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
      expect(script).toContain("Get-ScheduledTask");
      expect(script).not.toMatch(/(?:Register|Set|Start|Stop|Unregister)-ScheduledTask/);
      return { code: 0, stdout: taskStatus, stderr: "" };
    } };
    const read = () => runDoctor({ host });
    const report = await read();
    expect(report.capabilities.map(row => row.id)).toEqual([...CAPABILITY_IDS, ...WSL_CAPABILITY_IDS]);
    expect(capability(report, "service.wsl.linger")).toMatchObject({ state: "degraded", reason: "WSL_LINGER_OFF" });
    expect(capability(report, "service.wsl.keepalive")).toMatchObject({ state: "degraded", reason: "WSL_KEEPALIVE_MISSING" });
    expect(calls.sort()).toEqual(["loginctl", "powershell.exe"]);
    for (const locale of ["en", "uk"] as const) {
      const formatted = formatDoctor(report, locale);
      expect(formatted).toContain('sudo loginctl enable-linger "$(id -un)"');
      expect(formatted).toContain("delegatus service install");
    }
    expect(JSON.stringify(report)).not.toContain("Ubuntu Dev");

    linger = "yes";
    taskStatus = "inactive";
    expect(capability(await read(), "service.wsl.keepalive")).toMatchObject({ state: "degraded", reason: "WSL_KEEPALIVE_INACTIVE" });
    taskStatus = "drifted";
    const drifted = await read();
    expect(capability(drifted, "service.wsl.keepalive")).toMatchObject({ state: "degraded", reason: "WSL_KEEPALIVE_DRIFTED" });
    for (const locale of ["en", "uk"] as const) {
      expect(formatDoctor(drifted, locale)).toContain("delegatus service install");
    }
    taskStatus = "ready";
    for (const id of WSL_CAPABILITY_IDS) expect(capability(await read(), id)).toMatchObject({ state: "available", reason: null });
    delete host.env.WSL_DISTRO_NAME;
    expect(capability(await read(), "service.wsl.keepalive")).toMatchObject({ state: "unknown", reason: "WSL_KEEPALIVE_UNKNOWN" });
  });

  test("WSL 1 doctor shows the conversion command and skips WSL 2 probes", async () => {
    const { host } = fakeHost();
    host.wslService = { uid: 501, wsl1: true, run: async () => { throw new Error("WSL 2 probe"); } };
    const report = await runDoctor({ host });
    expect(report.capabilities.map(row => row.id)).toEqual([...CAPABILITY_IDS]);
    expect(capability(report, "service.login")).toMatchObject({ state: "blocked", reason: "WSL_1_UNSUPPORTED" });
    for (const locale of ["en", "uk"] as const) {
      expect(formatDoctor(report, locale)).toContain("wsl.exe --set-version <distro> 2");
    }
  });

  test("a fresh host names missing prerequisites and leaves history independent", async () => {
    const { host, entries } = fakeHost();
    entries.clear();
    const report = await runDoctor({ host });
    expect(report.capabilities.map(row => row.reason)).toEqual([
      "CLI_MISSING", "CLI_MISSING", "AUTH_ABSENT", "TRANSCRIPT_ROOT_MISSING",
      "TRANSCRIPT_ROOT_MISSING", "WHISPER_VENV_MISSING", null, "SERVICE_RUNNING",
    ]);
    expect(capability(report, "transcripts.claude").state).toBe("degraded");
  });

  for (const [id, source] of [
    ["auth.codex", [".codex", "auth.json"]],
    ["transcripts.claude", [".claude", "projects"]],
    ["transcription.local", [".cache", "delegatus", "whisper-venv", "bin", "python"]],
  ] as const) test(`${id} unreadable source is unknown and reveals no error text`, async () => {
    const { host, entries } = fakeHost();
    entries.set(path.join(host.home, ...source), "unreadable");
    const report = await runDoctor({ host });
    expect(capability(report, id)).toMatchObject({ state: "unknown", reason: "PROBE_ERROR" });
    expect(capability(report, "engine.claude").state).toBe("available");
  });

  test("binary discovery skips unusable candidates and retains unknown only without a usable candidate", async () => {
    const { host, entries } = fakeHost();
    const candidates = agentBinaryCandidates("codex", { home: host.home, envPath: host.env.PATH });
    entries.set(candidates[0], "unreadable");
    entries.set(candidates[1], "present");
    expect(capability(await runDoctor({ host }), "engine.codex").state).toBe("available");
    entries.delete(candidates[1]);
    expect(capability(await runDoctor({ host }), "engine.codex")).toMatchObject({ state: "unknown", reason: "PROBE_ERROR" });
  });

  test.skipIf(process.platform === "win32")("real binary discovery agrees with the launcher without executing a later candidate", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "doctor-binaries-"));
    try {
      const host = doctorHost(); host.home = root; host.env = { PATH: "" };
      const candidates = agentBinaryCandidates("codex", { home: root, envPath: "" });
      const marker = path.join(root, "executed");
      for (const [index, mode] of [[0, 0o644], [1, 0o755]] as const) {
        await mkdir(path.dirname(candidates[index]), { recursive: true });
        await writeFile(candidates[index], `#!/bin/sh\nprintf executed > '${marker.replaceAll("'", "'\\''")}'\n`);
        await chmod(candidates[index], mode);
      }
      host.viewer = async () => "reachable";
      expect(findAgentBinary("codex", { home: root, envPath: "" })).toBe(candidates[1]);
      expect(capability(await runDoctor({ host }), "engine.codex").state).toBe("available");
      expect(await readdir(root)).not.toContain("executed");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("binary overrides and container shims are inspected without executing them", async () => {
    const { host, entries, inspected } = fakeHost();
    host.env.LLV_DOCKER_NSENTER_SHIMS = "1";
    host.env.LLV_CODEX_BINARY = path.join(host.home, "quoted ; command");
    entries.set(host.env.LLV_CODEX_BINARY, "present");
    const report = await runDoctor({ host });
    expect(capability(report, "engine.codex").state).toBe("available");
    expect(inspected).toContain(host.env.LLV_CODEX_BINARY);
    expect(inspected).toContain("/usr/local/bin/claude");
    expect(JSON.stringify(report) + formatDoctor(report)).not.toContain("quoted ; command");
  });

  test("oversized search paths fail closed without unbounded filesystem work", async () => {
    const { host, inspected } = fakeHost();
    host.env.PATH = "x".repeat(32769);
    const report = await runDoctor({ host });
    expect(capability(report, "engine.codex").reason).toBe("PROBE_ERROR");
    expect(inspected.some(file => file.includes("x".repeat(100)))).toBe(false);
  });

  for (const [answer, state, reason] of [
    ["reachable", "available", null], ["auth-required", "degraded", "VIEWER_AUTH_REQUIRED"],
    ["unreachable", "blocked", "VIEWER_UNREACHABLE"], ["unrecognized", "unknown", "VIEWER_UNRECOGNIZED"],
  ] as const) test(`viewer ${answer}`, async () => {
    const { host } = fakeHost();
    host.viewer = async (port) => { expect(port).toBe(12345); return answer; };
    expect(capability(await runDoctor({ host, port: 12345 }), "viewer.server")).toMatchObject({ state, reason });
  });

  test("hung probes expire; late rejections are handled and start no later reads", async () => {
    const { report, count, after, elapsed } = await watchDoctorChild(path.resolve("bin/doctor.mjs"));
    expect(report.capabilities.every(row => row.state === "unknown" && row.reason === "PROBE_TIMEOUT" && row.timedOut)).toBe(true);
    expect(count).toBeGreaterThan(0);
    expect(after).toBe(count);
    expect(elapsed).toBeLessThan(2500);
    expect(JSON.stringify(report)).not.toContain("synthetic private detail");
  });

  test("parent watchdog rejects a six-second probe deadline and reaps its child", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "doctor-watchdog-"));
    try {
      const source = await readFile(path.resolve("bin/doctor.mjs"), "utf8");
      const delayed = source.replace("DOCTOR_PROBE_TIMEOUT_MS = 1500", "DOCTOR_PROBE_TIMEOUT_MS = 6000");
      expect(delayed).not.toBe(source);
      for (const name of ["agent-binaries.mjs", "login-service-status.mjs", "service-manager.mjs", "wsl-environment.mjs", "wsl-service.mjs"]) await copyFile(path.resolve("bin", name), path.join(root, name));
      const modulePath = path.join(root, "doctor.mjs");
      await writeFile(modulePath, delayed);
      await expect(watchDoctorChild(modulePath)).rejects.toThrow("report and exit watchdog");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("Whisper cache selection respects explicit, current, legacy and former roots", async () => {
    const { host, entries } = fakeHost();
    const root = path.join(host.home, ".cache");
    const python = (...parts: string[]) => path.join(root, ...parts, "whisper-venv", "bin", "python");
    expect(await doctorWhisperPython(host)).toBe(python("delegatus"));
    entries.clear();
    entries.set(path.join(root, "agent-log-viewer"), "present");
    entries.set(path.join(root, "agent-log-viewer", "whisper-venv"), "present");
    expect(await doctorWhisperPython(host)).toBe(python("agent-log-viewer"));
    entries.clear();
    entries.set(path.join(root, "live-log-viewer", "whisper-venv"), "present");
    expect(await doctorWhisperPython(host)).toBe(python("live-log-viewer"));
    host.env.LLV_WHISPER_VENV = path.join(host.home, "chosen venv");
    expect(await doctorWhisperPython(host)).toBe(path.join(host.env.LLV_WHISPER_VENV, "bin", "python"));
  });

  test("Whisper unreadable cache does not turn into an absent interpreter", async () => {
    const { host, entries } = fakeHost();
    entries.set(path.join(host.home, ".cache", "delegatus"), "unreadable");
    expect(capability(await runDoctor({ host }), "transcription.local").reason).toBe("PROBE_ERROR");
  });
});

test("installed doctor requires a worker ready frame and explains a missing update dependency", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "worker-probe-"));
  const { host } = fakeHost();
  await mkdir(path.join(root, ".next/server"), { recursive: true });
  const worker = path.join(root, ".next/server/mcp-task-worker.js");
  try {
    for (const source of [null, 'import "./absent.js";', 'console.log("{}");', `console.log('{"id":0,"control":{"ready":null}}');`]) {
      if (source) await writeFile(worker, source);
      const report = await runDoctor({ host, standalone: root });
      expect(capability(report, "update.node").reason).toBe("NODE_MISSING");
      if (source?.includes("ready")) {
        expect(capability(report, "worker.mcp").state).toBe("available");
      } else {
        expect(capability(report, "worker.mcp").state).toBe("blocked");
        for (const lang of ["en", "uk"] as const) {
          expect(formatDoctor(report, lang)).toContain("bun add -g --force delegatus-cli@latest");
          expect(formatDoctor(report, lang)).toContain("Node.js");
        }
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

describe("thin doctor command", () => {
  test("JSON and both human languages consume the same report", async () => {
    const report = await runDoctor({ host: fakeHost().host });
    for (const [args, lang] of [[["--json"], "en"], [[], "en"], [[], "uk"]] as const) {
      const output: string[] = [];
      const exit = await runDoctorCommand([...args], { lang, run: async () => report, log: line => output.push(line) });
      expect(exit).toBe(0);
      expect(output).toEqual([args.length ? JSON.stringify(report) : formatDoctor(report, lang)]);
    }
    expect(formatDoctor(report, "en")).toContain("Python is present");
    expect(formatDoctor(report, "uk")).toContain("Python наявний");
  });

  test("blocked yields 1; unknown remains advisory; internal failures yield 2 without raw errors", async () => {
    const { host, entries } = fakeHost(); entries.clear();
    expect(await runDoctorCommand([], { run: options => runDoctor({ ...options, host }), log: () => {} })).toBe(1);
    host.inspect = async () => { throw new Error("private content"); };
    expect(await runDoctorCommand([], { run: options => runDoctor({ ...options, host }), log: () => {} })).toBe(0);
    const output: string[] = [];
    expect(await runDoctorCommand([], { run: async () => { throw new Error("private content"); }, log: line => output.push(line) })).toBe(2);
    expect(output.join()).not.toContain("private content");
  });

  test("only supported flags and bounded ports reach a probe", async () => {
    let calls = 0;
    const run = async () => { calls++; return runDoctor({ host: fakeHost().host }); };
    for (const args of [["--port"], ["--port", "0"], ["--port", "65536"], ["--port", "1;command"], ["--origin", "elsewhere"], ["--new-token"], ["--json", "--json"], ["--port", "4", "--port", "5"]]) {
      expect(await runDoctorCommand(args, { run, log: () => {} })).toBe(2);
    }
    expect(await runDoctorCommand(["--help"], { run, log: () => {} })).toBe(0);
    expect(calls).toBe(0);
    const ports: number[] = [];
    expect(await runDoctorCommand(["--port", "65535"], { run: async options => { ports.push(options?.port ?? 0); return run(); }, log: () => {} })).toBe(0);
    expect(ports).toEqual([65535]);
  });
});

test("packaged CLI runs offline from another cwd without custody, updates or writes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "doctor-package-"));
  const server = http.createServer((_req, res) => { res.writeHead(204, { "x-delegatus-diagnostics": "1" }); res.end(); });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const bin = path.join(root, "package", "bin");
    const home = path.join(root, "home");
    await mkdir(bin, { recursive: true }); await mkdir(home);
    for (const name of ["cli.mjs", "launcher-inherited-children.mjs", "doctor.mjs", "doctor-command.mjs", "install-messages.mjs", "agent-binaries.mjs", "launcher-deadline.mjs", "login-service-status.mjs", "service-manager.mjs", "wsl-environment.mjs", "wsl-service.mjs"]) {
      await copyFile(path.resolve("bin", name), path.join(bin, name));
    }
    // These modules would fail if doctor entered any launcher path.
    for (const name of ["launcher-credentials.mjs", "cli-checkout.mjs", "tailscale.mjs"]) {
      await writeFile(path.join(bin, name), 'throw new Error("launcher path entered");');
    }
    const config = path.join(home, "config");
    await mkdir(config);
    await mkdir(path.join(home, ".codex"));
    const credential = path.join(home, ".codex", "auth.json");
    const fixtureContent = "synthetic credential contents";
    await writeFile(credential, fixtureContent);
    const before = (await readdir(home, { recursive: true })).sort();
    for (const [lang, json, broken] of [["en", true, false], ["uk", false, false], ["en", true, true]] as const) {
      if (broken) await writeFile(path.join(bin, "doctor-command.mjs"), 'throw new Error("synthetic private detail");');
      const child = Bun.spawn([process.execPath, path.join(bin, "cli.mjs"), "doctor", ...(json ? ["--json"] : []), "--port", String(port)], {
        cwd: home, env: { PATH: "", HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config,
          XDG_CACHE_HOME: path.join(home, "cache"), TMPDIR: tmpdir(), LLV_STATE_DIR: path.join(config, "state"),
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${port}`, LLV_LANG: lang,
          LLV_LAUNCHER_CREDENTIAL_HANDOFF: "1" }, stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (broken) {
        expect(exit).toBe(2);
        expect(stdout).toBe("");
        expect(stderr.trim()).toBe("Diagnostics could not complete.");
        continue;
      }
      expect(exit).toBe(1); // Engine and local-transcription executables are absent.
      expect(stderr).toBe("");
      if (json) {
        const report: CapabilityReport = JSON.parse(stdout);
        expect(report.schemaVersion).toBe(1);
        expect(capability(report, "auth.codex").state).toBe("available");
        expect(capability(report, "viewer.server").state).toBe("available");
      } else expect(stdout).toContain("Діагностика Delegatus");
      expect(stdout).not.toContain(fixtureContent); expect(stdout).not.toContain(home);
    }
    expect((await readdir(home, { recursive: true })).sort()).toEqual(before);
    expect(await readFile(credential, "utf8")).toBe(fixtureContent);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("real host recognizes only its endpoint and never follows redirects", async () => {
  let hits = 0;
  const target = http.createServer((_req, res) => { hits++; res.end(); });
  const source = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${(target.address() as { port: number }).port}` }); res.end();
  });
  try {
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    await new Promise<void>(resolve => source.listen(0, "127.0.0.1", resolve));
    expect(await doctorHost().viewer((source.address() as { port: number }).port, new AbortController().signal)).toBe("unrecognized");
    expect(hits).toBe(0);
  } finally {
    await Promise.all([source, target].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
});

test("real Bun Viewer probe bypasses ambient proxies and sends only the loopback HEAD", async () => {
  const requests: Array<{ method?: string; url?: string; hasCredentials: boolean }> = [];
  let proxyHits = 0;
  const target = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, hasCredentials: !!(req.headers.authorization || req.headers.cookie) });
    res.writeHead(204, { "x-delegatus-diagnostics": "1" }); res.end();
  });
  const proxy = http.createServer((_req, res) => {
    proxyHits++;
    res.writeHead(204, { "x-delegatus-diagnostics": "1" }); res.end();
  });
  try {
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const port = (target.address() as { port: number }).port;
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const program = `
      import { doctorHost } from ${JSON.stringify(new URL("./doctor.mjs", import.meta.url).href)};
      console.log(await doctorHost().viewer(${port}, AbortSignal.timeout(1500)));
    `;
    const child = Bun.spawn([process.execPath, "--eval", program], {
      env: { ...process.env, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl,
        ALL_PROXY: proxyUrl, all_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" },
      stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit).toBe(0); expect(stderr).toBe(""); expect(stdout.trim()).toBe("reachable");
    expect(proxyHits).toBe(0);
    expect(requests).toEqual([{ method: "HEAD", url: "/api/onboarding/diagnostics", hasCredentials: false }]);
  } finally {
    await Promise.all([target, proxy].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  }
});

test("real Viewer transport aborts a hung request and closes its connection", async () => {
  let admitted!: () => void;
  let closed!: () => void;
  const received = new Promise<void>(resolve => { admitted = resolve; });
  const disconnected = new Promise<void>(resolve => { closed = resolve; });
  const server = http.createServer(() => { admitted(); });
  server.on("connection", socket => { socket.once("close", closed); });
  const watchdog = AbortSignal.timeout(3000);
  const timeout = new Promise<never>((_, reject) => {
    watchdog.addEventListener("abort", () => reject(new Error("transport watchdog")), { once: true });
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const controller = new AbortController();
    const result = doctorHost().viewer((server.address() as { port: number }).port, controller.signal);
    const rejected = result.then(() => { throw new Error("expected transport rejection"); }, error => error);
    await Promise.race([received, timeout]);
    controller.abort(new Error("fixture abort"));
    expect((await rejected).message).toBe("fixture abort");
    await Promise.race([disconnected, timeout]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test.skipIf(process.platform === "win32")("real cache resolver honors an existing rename symlink without creating one", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "doctor-cache-"));
  try {
    const legacy = path.join(root, "agent-log-viewer");
    await mkdir(path.join(legacy, "whisper-venv"), { recursive: true });
    await symlink(legacy, path.join(root, "delegatus"), "dir");
    const host = doctorHost(); host.env = { XDG_CACHE_HOME: root };
    expect(await doctorWhisperPython(host)).toBe(path.join(legacy, "whisper-venv", "bin", "python"));
  } finally { await rm(root, { recursive: true, force: true }); }
});
