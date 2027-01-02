import { describe, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { bunArchives, digest, releasePackage, validatePackage, verifiedBun } from "./manifest";
import { alive, appMetReleasedLimit, appSessionData, commandFailure, comparablePath, end, exited, hasFinishedPageEvidence, hasRenderedEvidence, holdSlowServer, installOutage, intelIsTranslated, mayOpenAgain, openReleasedApp, outageDecision, processCensus, processStart, reapEvidenceFilters, RecordedPIDs, relaunchServerSource, releasedAppStarts, runCommand, releasedStartLimit, silentHost, smokeEnvironment, smokeStdio, startReleased, throughOutage, unansweredDownload, unansweredHost, waitForHosts, plainFailureMessage } from "./smoke-platform.mjs";

describe("launcher platform archives", () => {
  test("keeps Darwin as the default", () => {
    expect(bunArchives()).toEqual({ arm64: "bun-darwin-aarch64.zip", x86_64: "bun-darwin-x64-baseline.zip" });
    expect(bunArchives("darwin")).toEqual(bunArchives());
  });
  test("uses Linux arm64 and baseline Intel archives", () => {
    expect(bunArchives("linux")).toEqual({ arm64: "bun-linux-aarch64.zip", x86_64: "bun-linux-x64-baseline.zip" });
  });
  test.each(["", "windows", "../linux"])("refuses an unsupported platform %s", platform => {
    expect(() => bunArchives(platform)).toThrow("Unsupported launcher platform");
  });
});

describe("Mac runtime manifest", () => {
  const bytes = new TextEncoder().encode("archive fixture");
  const name = "bun-darwin-aarch64.zip";
  const hash = digest(bytes, "sha256");
  test("accepts the exact named Bun checksum", () => {
    expect(verifiedBun(bytes, `${hash}  ${name}\n`, name)).toBe(hash);
    expect(verifiedBun(bytes, `${hash} *${name}\n`, name)).toBe(hash);
  });
  test.each([`${"0".repeat(64)}  ${name}`, `${hash}  different.zip`, "bad checksum", `${hash}  ../${name}`])("rejects a mismatched archive or checksum: %s", sums => {
    expect(() => verifiedBun(bytes, sums, name)).toThrow();
  });
  const revision = "a".repeat(40);
  const integrity = `sha512-${digest(bytes, "sha512")}`;
  const valid = { name: "delegatus-cli", version: "2.0.0", gitHead: revision, dist: { tarball: "https://registry.npmjs.org/delegatus-cli/-/delegatus-cli-2.0.0.tgz", integrity } };
  test("pins package version, revision, URL and publisher integrity", () => {
    expect(validatePackage(valid, "2.0.0", revision, integrity)).toEqual({ version: "2.0.0", gitHead: revision, tarball: valid.dist.tarball, integrity });
  });
  test.each([
    { ...valid, name: "other" }, { ...valid, version: "1.0.0" }, { ...valid, gitHead: "b".repeat(40) },
    { ...valid, dist: { ...valid.dist, tarball: "http://registry.npmjs.org/delegatus-cli/-/archive.tgz" } },
    { ...valid, dist: { ...valid.dist, tarball: "https://registry.npmjs.org.evil.invalid/delegatus-cli/-/archive.tgz" } },
    { ...valid, dist: { ...valid.dist, integrity: "sha256-invalid" } },
    { ...valid, dist: { ...valid.dist, tarball: "https://registry.npmjs.org/delegatus-cli/-/delegatus-cli-1.11.0.tgz" } },
  ])("refuses changed registry identity %#", value => {
    expect(() => validatePackage(value, "2.0.0", revision, integrity)).toThrow();
  });
  test("refuses integrity different from the publisher", () => {
    expect(() => validatePackage(valid, "2.0.0", revision, "sha512-different")).toThrow();
  });
});

describe("release tarball download", () => {
  const version = "2.0.0";
  const revision = "a".repeat(40);
  const contents = "npm tarball fixture";
  const integrity = `sha512-${digest(new TextEncoder().encode(contents), "sha512")}`;
  const metadata = `https://registry.npmjs.org/delegatus-cli/${version}`;
  const tarball = `https://registry.npmjs.org/delegatus-cli/-/delegatus-cli-${version}.tgz`;

  async function withRegistry(
    statuses: number[],
    check: (requests: string[], delays: number[]) => Promise<void>,
    body = contents,
  ) {
    const requests: string[] = [];
    const delays: number[] = [];
    let now = 0;
    let attempt = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const sleep = spyOn(Bun, "sleep").mockImplementation(async (delay) => {
      if (typeof delay !== "number") throw new Error("Expected a delay in milliseconds");
      delays.push(delay);
      now += delay;
    });
    const respond = async (...[url, init]: Parameters<typeof fetch>) => {
      requests.push(String(url));
      init?.signal?.throwIfAborted();
      if (url === metadata) {
        return Response.json({ name: "delegatus-cli", version, gitHead: revision, dist: { tarball, integrity } });
      }
      if (url !== tarball) throw new Error("Unexpected registry URL");
      const status = statuses[Math.min(attempt++, statuses.length - 1)];
      return new Response(status === 200 ? body : null, { status });
    };
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(respond, {
      preconnect: () => { throw new Error("Unexpected registry preconnect"); },
    }));
    try {
      await check(requests, delays);
    } finally {
      fetch.mockRestore();
      sleep.mockRestore();
      clock.mockRestore();
    }
  }

  test("downloads and verifies the tarball after a 404 then 200", async () => {
    await withRegistry([404, 200], async (requests, delays) => {
      await expect(releasePackage(version, revision, integrity)).resolves.toEqual({
        version, gitHead: revision, tarball, integrity, bytes: contents.length,
      });
      expect(requests).toEqual([metadata, tarball, tarball]);
      expect(delays).toEqual([5_000]);
    });
  });

  test("backs off after successive 5xx statuses", async () => {
    await withRegistry([500, 503, 200], async (requests, delays) => {
      await expect(releasePackage(version, revision, integrity)).resolves.toHaveProperty("bytes", contents.length);
      expect(requests).toEqual([metadata, tarball, tarball, tarball]);
      expect(delays).toEqual([5_000, 10_000]);
    });
  });

  test("reports the exhausted window and last HTTP status", async () => {
    await withRegistry([404, 503], async (requests, delays) => {
      await expect(releasePackage(version, revision, integrity)).rejects.toThrow(
        "Tarball download retry window (15 minutes) exhausted. Last status was HTTP 503.",
      );
      expect(requests).toEqual([metadata, ...delays.map(() => tarball)]);
      expect(delays.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000]);
      expect(Math.max(...delays)).toBe(60_000);
      expect(delays.reduce((elapsed, delay) => elapsed + delay, 0)).toBe(15 * 60_000);
    });
  });

  test("bounds the final request by the remaining window", async () => {
    const realTimeout = AbortSignal.timeout;
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
      ms < 60_000 ? AbortSignal.abort(new DOMException("Timed out", "TimeoutError")) : realTimeout(ms));
    try {
      await withRegistry([404], async () => {
        await expect(releasePackage(version, revision, integrity)).rejects.toThrow(
          "Tarball download retry window (15 minutes) exhausted. Last status was HTTP 404.",
        );
        expect(timeout.mock.calls.at(-1)).toEqual([45_000]);
      });
    } finally {
      timeout.mockRestore();
    }
  });

  test.each([403, 429])("fails immediately on HTTP %i", async status => {
    await withRegistry([status, 200], async (requests, delays) => {
      await expect(releasePackage(version, revision, integrity)).rejects.toThrow(`Download failed: HTTP ${status}`);
      expect(requests).toEqual([metadata, tarball]);
      expect(delays).toEqual([]);
    });
  });

  test("rejects a checksum mismatch after recovering from a 404", async () => {
    await withRegistry([404, 200], async (requests, delays) => {
      await expect(releasePackage(version, revision, integrity)).rejects.toThrow("Registry tarball checksum mismatch");
      expect(requests).toEqual([metadata, tarball, tarball]);
      expect(delays).toEqual([5_000]);
    }, "different contents");
  });
});

describe("Mac smoke rendered evidence", () => {
  const label = "reuse-en-Light-minimum";
  test("refuses the ready-only reuse evidence from the native run", () => {
    expect(hasRenderedEvidence([`${label}/001-ready.png`], label)).toBe(false);
  });
  test("accepts the completed post-navigation page frame", () => {
    expect(hasRenderedEvidence([`${label}/001-ready.png`, `${label}/002-page.png`], label)).toBe(true);
  });
  test.each([
    { frames: [] },
    { frames: ["reuse-uk-Light-minimum/002-page.png"] },
    { frames: [`${label}-other/002-page.png`] },
    { frames: [`${label}/002-page.png.partial`] },
    { frames: [`${label}/002-page-extra.png`] },
    { frames: [`${label}/nested/002-page.png`] },
  ])("refuses missing, unrelated or incomplete page evidence %#", ({ frames }) => {
    expect(hasRenderedEvidence(frames, label)).toBe(false);
  });
  test("keeps native dialog evidence without a web navigation", () => {
    expect(hasRenderedEvidence(["confirm-en-Light-minimum/001-needs-install.png"], "confirm-en-Light-minimum")).toBe(true);
    expect(hasRenderedEvidence(["confirm-en-light-minimum/001-needs-install.png"], "confirm-en-Light-minimum")).toBe(true);
    expect(hasRenderedEvidence(["other-confirm-en-Light-minimum/001-needs-install.png"], "confirm-en-Light-minimum")).toBe(false);
    for (const mode of ["missing-key", "wrong-key", "community-stopped"]) {
      expect(hasRenderedEvidence([`legacy-${mode}-en/001-access-unavailable.png`], `legacy-${mode}-en`)).toBe(true);
    }
  });
  test.each(["already-running", "app-started", "protected", "community-running"].flatMap(mode => ["en", "uk"].map(language => `legacy-${mode}-${language}`)))("requires a finished page for %s", label => {
    const frames = [`${label}/002-page.png`];
    expect(hasRenderedEvidence([`${label}/001-ready.png`, `${label}/002-page-loading.png`], label)).toBe(false);
    expect(hasFinishedPageEvidence(frames, label, "WEB language=en-US ready=complete\nCAPTURED page")).toBe(false);
    expect(hasFinishedPageEvidence(frames, label, "PAGE state=loading-shell\nCAPTURED page")).toBe(false);
    expect(hasFinishedPageEvidence(frames, label, "PAGE state=finished")).toBe(false);
    expect(hasFinishedPageEvidence(frames, label, "CAPTURED page\nPAGE state=finished")).toBe(false);
    expect(hasFinishedPageEvidence([], label, "PAGE state=finished\nCAPTURED page")).toBe(false);
    expect(hasFinishedPageEvidence(frames, label, "PAGE state=finished\nCAPTURED page\nPAGE failed: loading-shell")).toBe(false);
    expect(hasFinishedPageEvidence(frames, label, "PAGE state=loading-shell\nPAGE state=finished\nCAPTURED page\n")).toBe(true);
  });
  test("requires the same completion acknowledgment for own-installation reuse", () => {
    for (const reuse of [label, "protected-reuse-uk-dark", "relaunch-2.0.0-relaunch-en", "relaunch-99.0.0-not-found-uk"]) {
      const frames = [`${reuse}/002-page.png`];
      expect(hasRenderedEvidence([`${reuse}/001-ready.png`], reuse)).toBe(false);
      expect(hasFinishedPageEvidence(frames, reuse, "CAPTURED page")).toBe(false);
      expect(hasFinishedPageEvidence(frames, reuse, "PAGE state=finished\nCAPTURED page")).toBe(true);
    }
  });
});

describe("Mac page readiness probe", () => {
  const script = readFileSync(new URL("../../macos/Resources/page-readiness.js", import.meta.url), "utf8");
  function probe(html: string, ready = "complete") {
    const dom = new Window();
    dom.document.body.innerHTML = html;
    Object.defineProperty(dom.document, "readyState", { value: ready });
    // This DOM has no layout engine; provide a painted rectangle for visible
    // elements. The resource itself still parses and queries the real markup.
    const paintedRects = dom.document.body.getClientRects();
    paintedRects.length = 1;
    dom.HTMLElement.prototype.getClientRects = () => paintedRects;
    return { dom, state: () => dom.eval(script) as string };
  }
  test.each(["loading", "interactive"])("waits for document %s", ready => {
    const { dom, state } = probe("<main>Delegatus</main>", ready);
    try { expect(state()).toBe("document-loading"); } finally { dom.close(); }
  });
  test.each([
    '<div data-skeleton="board">Loading…</div>',
    '<div class="kb" data-kanban-skeleton><span>Завантаження…</span></div>',
    '<div data-kanban-columns-skeleton>In progress</div>',
    '<div aria-busy="true">Delegatus</div>',
    '<span class="skeleton-pulse">Loading…</span>',
  ])("rejects a completed document with a loading shell %#", html => {
    const { dom, state } = probe(html);
    try { expect(state()).toBe("loading-shell"); } finally { dom.close(); }
  });
  test("rejects an empty document", () => {
    const { dom, state } = probe("");
    try { expect(state()).toBe("empty"); } finally { dom.close(); }
  });
  test("observes delayed content replacing the retained legacy shell", () => {
    const { dom, state } = probe('<main><div data-skeleton="board">Loading…</div></main>');
    try {
      expect(state()).toBe("loading-shell");
      dom.document.querySelector("main")!.innerHTML = "<h1>Overview</h1><p>No tasks</p><span>reconnecting</span>";
      expect(state()).toBe("finished");
    } finally { dom.close(); }
  });
  test("keeps refusing a lasting loading shell", () => {
    const { dom, state } = probe('<main data-kanban-skeleton>Loading…</main>');
    try { for (let observation = 0; observation < 4; observation++) expect(state()).toBe("loading-shell"); }
    finally { dom.close(); }
  });
  test("ignores hidden loading placeholders on a painted page", () => {
    const { dom, state } = probe('<main>Налаштування Delegatus</main><div data-skeleton="board" style="display:none">Loading…</div>');
    try { expect(state()).toBe("finished"); } finally { dom.close(); }
  });
});

describe("Mac smoke fixture input", () => {
  test.each([undefined, "", "fixture input\n"])("preserves supplied stdin and closes absent stdin %#", input => {
    const result = execFileSync("/bin/cat", [], { encoding: "utf8", stdio: smokeStdio(input), input, timeout: 10_000 });
    expect(result).toBe(input ?? "");
  });
});

describe("Mac smoke session environment", () => {
  const session = { user: "runner-fixture", home: "/fixture/cases/h3" };
  test("keeps server settings while the case home and fixed session values win", () => {
    const environment = smokeEnvironment(session, { LLV_LANG: "uk", LLV_TOKEN: "fixture", HOME: "/foreign", PATH: "/foreign/bin", DELEGATUS_TELEMETRY: "1" });
    expect(environment).toEqual({
      LLV_LANG: "uk", LLV_TOKEN: "fixture",
      HOME: session.home, USER: session.user, LOGNAME: session.user,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin", DELEGATUS_TELEMETRY: "0",
    });
  });
  test("inherits nothing from the driver's own environment", () => {
    expect(Object.keys(smokeEnvironment(session)).sort()).toEqual(["DELEGATUS_TELEMETRY", "HOME", "LOGNAME", "PATH", "USER"]);
  });
  test.each([
    { user: "", home: "/fixture/home" },
    { user: "runner-fixture", home: "relative/home" },
    { user: "runner-fixture", home: undefined },
  ])("refuses a session without a user or an absolute home %#", context => {
    expect(() => smokeEnvironment(context)).toThrow("Invalid smoke session context");
  });
});

describe("Mac smoke app session data", () => {
  test("names only the bundle's own preferences, restored windows and web data under the runner home", () => {
    const paths = appSessionData("/fixture/runner", "org.delegatus.app");
    expect(paths).toEqual([
      "/fixture/runner/Library/Preferences/org.delegatus.app.plist",
      "/fixture/runner/Library/Saved Application State/org.delegatus.app.savedState",
      "/fixture/runner/Library/WebKit/org.delegatus.app",
      "/fixture/runner/Library/Caches/org.delegatus.app",
      "/fixture/runner/Library/HTTPStorages/org.delegatus.app",
      "/fixture/runner/Library/HTTPStorages/org.delegatus.app.binarycookies",
    ]);
  });
  test.each([
    ["relative", "org.delegatus.app"],
    ["/fixture/runner", ""],
    ["/fixture/runner", "../Library"],
    ["/fixture/runner", "org/delegatus"],
    ["/fixture/runner", "single"],
  ])("refuses an owner that could reach beyond the bundle's data %#", (runnerHome, bundle) => {
    expect(() => appSessionData(runnerHome, bundle)).toThrow("Invalid app session data owner");
  });
});

describe("Intel smoke architecture guard", () => {
  test.each([
    { status: 0, stdout: "0\n", stderr: "", translated: false },
    { status: 1, stdout: "", stderr: "sysctl: unknown oid 'sysctl.proc_translated'\n", translated: false },
    { status: 0, stdout: "1\n", stderr: "", translated: true },
  ])("classifies documented translation probe result %#", ({ status, stdout, stderr, translated }) => {
    expect(intelIsTranslated({ status, stdout, stderr })).toBe(translated);
  });
  test.each([
    { status: 2, stdout: "", stderr: "permission denied" },
    { status: 1, stdout: "", stderr: "sysctl: permission denied for sysctl.proc_translated" },
    { status: 0, stdout: "unexpected\n", stderr: "" },
  ])("refuses a genuine or malformed translation probe failure %#", result => {
    expect(() => intelIsTranslated(result)).toThrow();
  });
});

describe("Mac smoke process paths", () => {
  test("folds leading private aliases so ps rows match the run root", () => {
    expect(comparablePath("123 1 /private/tmp/dlg-a/h0/bun /private/var/f/cli.mjs")).toBe("123 1 /tmp/dlg-a/h0/bun /var/f/cli.mjs");
    expect(comparablePath("/private/etc/hosts")).toBe("/etc/hosts");
    expect(comparablePath("/tmp/dlg-a")).toBe("/tmp/dlg-a");
  });
  test("leaves a private segment inside another path alone", () => {
    expect(comparablePath("/fixture/private/tmp/bun")).toBe("/fixture/private/tmp/bun");
    expect(comparablePath("/private/Users/fixture")).toBe("/private/Users/fixture");
  });
});

describe("Mac smoke command failures", () => {
  test("keeps the exit, signal, Node code and both streams", () => {
    const text = commandFailure("/usr/bin/log", { status: null, signal: "SIGTERM", code: "ENOBUFS", stdout: "first\nlast line\n", stderr: "" });
    expect(text).toBe("/usr/bin/log exited 1 signal SIGTERM (ENOBUFS): stderr: (empty); stdout tail: first\nlast line");
  });
  test("keeps only the stdout tail of a large output", () => {
    const text = commandFailure("/usr/bin/log", { status: 1, stdout: `${"x".repeat(10_000)}END`, stderr: "bad predicate" });
    expect(text.startsWith("/usr/bin/log exited 1: stderr: bad predicate; stdout tail: ")).toBe(true);
    expect(text.endsWith("END")).toBe(true);
    expect(text.length).toBeLessThan(4200);
  });
  test("falls back to the error message when both streams are empty", () => {
    expect(commandFailure("/bin/ps", { status: 2, message: "spawn failed" })).toBe("/bin/ps exited 2: stderr: (empty); stdout tail: (empty); spawn failed");
  });
});

describe("Mac smoke commands that wait on the driver's own child", () => {
  // The shape of `stop --all` against a launcher the driver started: signal
  // the PID, then wait until kill -0 stops answering. A zombie still answers,
  // so this ends only when the caller's event loop reaps its child.
  const waitGone = 'kill "$1"; while kill -0 "$1" 2>/dev/null; do sleep 0.05; done; echo gone';
  test("finishes because the driver keeps reaping while it waits", async () => {
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve(signal)));
    try {
      const output = await runCommand("/bin/sh", ["-c", waitGone, "sh", String(child.pid)], { timeout: 10_000 });
      expect(output.trim()).toBe("gone");
      expect(await exited).toBe("SIGTERM");
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  });
  test("rejects with the exit status and both streams", async () => {
    const failure = await runCommand("/bin/sh", ["-c", "echo out; echo err >&2; exit 3"]).catch(error => error);
    expect(failure.status).toBe(3);
    expect(commandFailure("/bin/sh", failure)).toBe("/bin/sh exited 3: stderr: err; stdout tail: out");
  });
  test("rejects a command that outlives its deadline with the signal", async () => {
    const failure = await runCommand("/bin/sleep", ["5"], { timeout: 200 }).catch(error => error);
    expect(failure.status).toBe(null);
    expect(failure.signal).toBe("SIGTERM");
    expect(commandFailure("/bin/sleep", failure)).toStartWith("/bin/sleep exited 1 signal SIGTERM: stderr: (empty); stdout tail: (empty)");
  });
  test("gives a command that reads stdin an immediate end of input", async () => {
    expect(await runCommand("/bin/cat", [], { timeout: 5_000 })).toBe("");
  });
});

describe("Mac smoke plain failure verdict", () => {
  test.each([
    "Delegatus did not become ready in time. Open Logs, check the last error, then try again.",
    "Delegatus не запустився вчасно. Відкрийте журнали, перевірте останню помилку й повторіть спробу.",
  ])("accepts the localized failure without the earlier probe log: %s", message => {
    expect(plainFailureMessage(`PROBE busy HEAD 404\nSTATE failed ${message}\nCAPTURED frame`)).toBe(message);
  });
  test.each([
    "", "PROBE busy HEAD 404", "STATE failed\nCAPTURED frame", "STATE failed HEAD 404",
    "STATE failed Open Logs\nLISTENER refused fixture", "STATE failed Open Logs\nSTART timed out",
  ])("rejects missing or technical window text %#", log => {
    expect(() => plainFailureMessage(log)).toThrow();
  });
});

const accepted = "  Open http://127.0.0.1:49168/ in your browser.";

describe("Mac smoke released stand-in", () => {
  // Each step is one poll of the driver's wait; no clock is involved.
  function released(launches: { exitsAt?: number; answersAt?: number; output: string }[], polls = 10) {
    let started = 0, poll = 0, launchedAt = 0;
    const current = () => launches[started - 1];
    const age = () => poll - launchedAt;
    return {
      starts: () => started,
      run: () => startReleased({
        launch: () => {
          const own = launches[started];
          assert(own, "no further start was expected");
          started += 1; launchedAt = poll;
          return { closed: () => own.exitsAt !== undefined && age() >= own.exitsAt, output: () => own.output };
        },
        answered: async () => current().answersAt !== undefined && age() >= current().answersAt!,
        until: async (label: string, check: () => Promise<boolean>, _timeout?: number, diagnostics = () => "") => {
          for (; poll < polls; poll += 1) if (await check()) return;
          throw new Error(`Timed out: ${label}\n${diagnostics()}`);
        },
      }),
    };
  }

  test("starts the old release again after its own 15 s limit stopped it", async () => {
    const fixture = released([{ exitsAt: 3, output: `journal\n${releasedStartLimit}\n` }, { answersAt: 2, output: accepted }]);
    expect(await fixture.run()).toBe(2);
    expect(fixture.starts()).toBe(2);
  });

  test("keeps one start while the old release is only slow", async () => {
    const fixture = released([{ answersAt: 8, output: accepted }]);
    expect(await fixture.run()).toBe(1);
  });

  // Run 53088333663: the server answered the driver and was then stopped by its
  // own launcher, so the app opened with no old Delegatus to find.
  test("an answer the old launcher did not accept is no start", async () => {
    const fixture = released([{ answersAt: 1, exitsAt: 3, output: `journal\n${releasedStartLimit}` }, { answersAt: 1, output: accepted.replace("/ in", "/?k=[redacted] in") }]);
    expect(await fixture.run()).toBe(2);
  });

  test("fails at once with the output when the old release exits for another reason", async () => {
    const fixture = released([{ exitsAt: 1, output: "port in use" }]);
    await expect(fixture.run()).rejects.toThrow("released launcher exited before it answered\nport in use");
    expect(fixture.starts()).toBe(1);
  });

  test("stays inside the caller's one deadline when no start ever answers", async () => {
    const fixture = released(Array.from({ length: 4 }, () => ({ exitsAt: 3, output: releasedStartLimit })));
    await expect(fixture.run()).rejects.toThrow("Timed out: released legacy root\nstart 4");
  });
});

describe("Mac smoke app-started old launcher", () => {
  // The app log of runs 52793063758 and 52720942976.
  const limited = `MENU-VALIDATED stop=disabled login=disabled
STATE starting
APP-LAUNCHER pid 13149
PROBE free URLError -1004
CAPTURED starting
PROBE waiting URLError -1001
PROBE free URLError -1004
[runtime host] journal schema: 0/1, committed batches 0
${releasedStartLimit}
LAUNCHER exited 1
START timed out; last observation: PROBE free URLError -1004
FAILURE start-failed
STATE failed Delegatus did not become ready in time. Open Logs, check the last error, then try again.
ACTIONS retry,logs
`;
  const lostAfterReady = `STATE starting\nAPP-LAUNCHER pid 13149\nPROBE ready HEAD 404 marker=none\nSTATE ready\n${releasedStartLimit}\n`;
  const answered = `STATE starting\n${accepted}\nSTATE ready\n`;

  test("recognises the old launcher's own limit before and after the app saw an answer", () => {
    expect(appMetReleasedLimit(limited)).toBe(true);
    expect(appMetReleasedLimit(lostAfterReady)).toBe(true);
  });

  test.each([
    ["no limit line", limited.replace(releasedStartLimit, "Port 49168 is in use.")],
    ["a longer limit", limited.replace("15 seconds", "150 seconds")],
    ["another exit status", limited.replace("LAUNCHER exited 1", "LAUNCHER exited 137")],
    ["a launcher that never exited", limited.replace("LAUNCHER exited 1\n", "")],
    ["a port that stayed busy", limited.replace("last observation: PROBE free", "last observation: PROBE busy")],
    ["another failure", limited.replace("FAILURE start-failed", "FAILURE operation-failed")],
    ["a busy-port screen", limited.replace("STATE failed", "STATE port-busy")],
    ["an install screen", limited.replace("STATE starting", "STATE needs-install")],
    ["an app that stopped after it was ready", `${lostAfterReady}STATE stopped\n`],
    ["a launcher that accepted the start", `${answered}${releasedStartLimit}\n`],
    ["an empty log", ""],
  ])("refuses %s", (_, log) => {
    expect(appMetReleasedLimit(log)).toBe(false);
    expect(mayOpenAgain({ log, starts: 1 })).toBe(false);
  });

  test("allows another start only below the limit of starts", () => {
    expect(mayOpenAgain({ log: limited, starts: releasedAppStarts - 1 })).toBe(true);
    expect(mayOpenAgain({ log: limited, starts: releasedAppStarts })).toBe(false);
  });

  function app(logs: string[]) {
    const cleaned: number[] = [];
    const log = () => logs[cleaned.length]!;
    return { cleaned, run: () => openReleasedApp({
      log, reopen: async starts => { cleaned.push(starts); },
      opened: async () => { if (!log().includes(accepted)) throw new Error(`diagnostics of ${log()}`); },
    }) };
  }

  test("opens the app again after the limit and counts the start that answered", async () => {
    const fixture = app([limited, lostAfterReady, answered]);
    expect(await fixture.run()).toBe(3);
    expect(fixture.cleaned).toEqual([1, 2]);
  });

  test("keeps one start when the first one answers", async () => {
    const fixture = app([answered]);
    expect(await fixture.run()).toBe(1);
    expect(fixture.cleaned).toEqual([]);
  });

  test("another failure on a later start ends the case with its diagnostics", async () => {
    const fixture = app([limited, limited.replace("STATE failed", "STATE port-busy"), answered]);
    await expect(fixture.run()).rejects.toThrow(/^start 2 of 5: diagnostics of [^]*STATE port-busy/);
    expect(fixture.cleaned).toEqual([1]);
  });

  test("the limit met on every allowed start fails with the last diagnostics", async () => {
    const fixture = app(Array.from({ length: releasedAppStarts + 1 }, () => limited));
    await expect(fixture.run()).rejects.toThrow(/^start 5 of 5: diagnostics of [^]*respond within 15 seconds/);
    expect(fixture.cleaned).toEqual([1, 2, 3, 4]);
  });
});

describe("Mac smoke download outage", () => {
  // The app log of run 52912827200.
  const silent = `STATE needs-install Install?
ACTIONS install,quit
STATE installing
ACTIONS cancel,logs
SETUP 1/3 Downloading and checking Bun
CAPTURED installing
curl: (28) Resolving timed out after 15046 milliseconds
curl: (28) Resolving timed out after 15094 milliseconds
curl: (28) Resolving timed out after 15029 milliseconds
An installation is already in progress or could not complete. Check Open Logs.
FAILURE install-failed
STATE failed Installation was interrupted or failed verification. Open Logs for details, then try again.
ACTIONS retry,logs
CAPTURED failed
`;
  const resolving = "curl: (28) Resolving timed out after 15029 milliseconds";

  test.each([
    resolving, "curl: (6) Could not resolve host: github.com", "curl: (7) Failed to connect to github.com port 443 after 15001 ms: Timeout was reached",
    "curl: (22) The requested URL returned error: 503", "error: DNSResolveFailed downloading package manifest left-pad",
    "error: ConnectionClosed downloading tarball next@16.3.6", "error: GET https://registry.npmjs.org/left-pad - 503",
  ])("reads an unanswered download: %s", line => { expect(unansweredDownload(line)).toBe(true); });

  test.each([
    "curl: (22) The requested URL returned error: 404", "curl: (23) Failure writing output to destination", "curl: (60) SSL certificate problem",
    "Bun checksum mismatch", "error: Integrity check failed for tarball: next", "error: GET https://registry.npmjs.org/left-pad - 404",
    "error: lockfile had changes, but lockfile is frozen", "",
  ])("leaves any other failure alone: %s", line => { expect(unansweredDownload(line)).toBe(false); });

  test("names the outage only when it ended the latest installation", () => {
    expect(installOutage(silent)).toBe(true);
    // The installer's output and the app's verdict reach the log on two paths.
    expect(installOutage(`STATE installing\nFAILURE install-failed\nSTATE failed x\n${resolving}\n`)).toBe(true);
    expect(installOutage(silent.replace("An installation is already", "Bun checksum mismatch\nAn installation is already"))).toBe(false);
    expect(installOutage(silent.replaceAll(/^curl.*\n/gm, ""))).toBe(false);
    expect(installOutage(silent.replace("FAILURE install-failed\n", ""))).toBe(false);
    expect(installOutage(`${silent}STATE installing\nBun checksum mismatch\nFAILURE install-failed\n`)).toBe(false);
    expect(installOutage("")).toBe(false);
  });

  test("names the host that was silent, including one behind a redirect", () => {
    const url = "https://github.com/bun.zip";
    expect(unansweredHost({ url, failed: false, stdout: "200 https://assets.example/bun.zip", stderr: "" })).toBe(null);
    expect(unansweredHost({ url, failed: false, stdout: "404 https://github.com/bun.zip", stderr: "" })).toBe(null);
    expect(unansweredHost({ url, failed: false, stdout: "503 https://github.com/bun.zip", stderr: "" })).toEqual({ host: "github.com", detail: "HTTP 503" });
    expect(unansweredHost({ url, failed: true, stdout: "302 https://assets.example/bun.zip", stderr: `${resolving}\n` })).toEqual({ host: "assets.example", detail: resolving });
    expect(unansweredHost({ url, failed: true, stdout: "", stderr: "killed" })).toEqual({ host: "github.com", detail: "killed" });
  });

  test("waits only inside the allowance", () => {
    const gone = { host: "github.com", detail: resolving };
    expect(outageDecision({ silent: null, waitedMs: 9, allowanceMs: 0 })).toBe("go");
    expect(outageDecision({ silent: gone, waitedMs: 99, allowanceMs: 100 })).toBe("wait");
    expect(outageDecision({ silent: gone, waitedMs: 100, allowanceMs: 100 })).toBe("fail");
  });

  function outage(silentProbes: number, leftMs = 60_000) {
    const allowance = { leftMs }, lines: string[] = [];
    let clock = 0, probes = 0;
    return { allowance, lines, probes: () => probes, wait: () => waitForHosts({
      allowance, now: () => clock, log: line => { lines.push(line); }, sleep: async ms => { clock += ms; },
      probe: async () => { probes += 1; clock += 15_000; return probes > silentProbes ? null : { host: "github.com", detail: resolving }; },
    }) };
  }

  test("says how long a short outage lasted and charges it to the run", async () => {
    const fixture = outage(2);
    await fixture.wait();
    expect(fixture.lines).toEqual([`download host github.com did not answer (${resolving}); it answered after 55 s`]);
    expect(fixture.allowance.leftMs).toBe(5_000);
    await fixture.wait();
    expect(fixture.lines).toHaveLength(1);
  });

  test("an outage past the allowance fails and names the host", async () => {
    const fixture = outage(Infinity);
    await expect(fixture.wait()).rejects.toThrow(`download host github.com did not answer for 75 s, the whole outage allowance left to this run: ${resolving}`);
    expect(fixture.probes()).toBe(4);
  });

  function download(outcomes: (boolean | "done")[]) {
    let attempts = 0, waits = 0;
    return { attempts: () => attempts, waits: () => waits, run: () => throughOutage({
      ready: async () => { waits += 1; },
      step: async attempt => {
        attempts = attempt;
        const outcome = outcomes[attempt - 1];
        if (outcome !== "done") throw Object.assign(new Error(`attempt ${attempt}`), { outage: outcome });
        return attempt;
      },
    }) };
  }

  test("repeats a download only for an outage, and waits for the host each time", async () => {
    const recovered = download([true, "done"]);
    expect(await recovered.run()).toBe(2);
    expect(recovered.waits()).toBe(2);
    const broken = download([false, "done"]);
    await expect(broken.run()).rejects.toThrow("attempt 1");
    expect(broken.attempts()).toBe(1);
    const lasting = download([true, true, true, "done"]);
    await expect(lasting.run()).rejects.toThrow("attempt 3");
  });

  async function served(handler: RequestListener, action: (origin: string) => Promise<void>) {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try { await action(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
    finally { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
  }

  test("the real curl probe accepts an answering host and names the silent one", async () => {
    let closedOrigin = "";
    await served((_, response) => response.end(), async origin => { closedOrigin = origin; });
    await served((request, response) => {
      if (request.url === "/moved") response.writeHead(302, { location: `${closedOrigin}/bun.zip` });
      else response.writeHead(request.url === "/busy" ? 503 : 200);
      response.end();
    }, async origin => {
      expect(await silentHost([`${origin}/`])).toBe(null);
      expect(await silentHost([`${origin}/`, `${origin}/busy`])).toEqual({ host: new URL(origin).host, detail: "HTTP 503" });
      const behind = await silentHost([`${origin}/moved`]);
      expect(behind?.host).toBe(new URL(closedOrigin).host);
      expect(behind?.detail).toStartWith("curl: (7) ");
    });
  });
});

describe("Mac smoke slow server", () => {
  type Monitor = { stoppedAfter: (waiting: boolean) => number; listener?: "verified" | "refused" };
  // The real fixture server, probed by a stand-in for the app's monitor loop.
  async function monitored({ stoppedAfter, listener = "verified" }: Monitor, action: (context: {
    hold: () => Promise<void>; endServer: () => Promise<void>; log: () => string; probes: () => string;
  }) => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), "mac-smoke-slow-"));
    const file = (name: string) => join(directory, name);
    writeFileSync(file("server.mjs"), relaunchServerSource({ phase: file("phase"), handshake: file("handshake"), leakedKey: file("leaked"), probes: file("probes") }));
    writeFileSync(file("probes"), "");
    const server = spawn(process.execPath, [file("server.mjs"), "0"], { stdio: "ignore" });
    const until = async (label: string, check: () => boolean) => {
      const deadline = Date.now() + 30_000;
      while (!check()) { if (Date.now() > deadline) throw new Error(`Timed out: ${label}`); await Bun.sleep(20); }
    };
    let log = "", running = true, loop: Promise<void> | undefined;
    const probes = () => readFileSync(file("probes"), "utf8");
    try {
      await until("fixture handshake", () => existsSync(file("handshake")) && readFileSync(file("handshake"), "utf8").endsWith("}"));
      const { port } = JSON.parse(readFileSync(file("handshake"), "utf8"));
      loop = (async () => {
        for (let failures = 0; running; await Bun.sleep(20)) {
          let result = "ready";
          try { await fetch(`http://127.0.0.1:${port}/api/onboarding/diagnostics`, { method: "HEAD", signal: AbortSignal.timeout(1000) }); }
          catch (error) { result = (error as Error).name === "TimeoutError" ? "waiting" : "free"; }
          if (result === "ready") { failures = 0; continue; }
          failures += 1;
          log += `MONITOR ${result} URLError; LISTENER ${listener} bun (PID 7): fixture\n`;
          if (failures >= stoppedAfter(result === "waiting")) log += "STATE stopped\n";
        }
      })();
      await action({
        hold: () => holdSlowServer({ setPhase: phase => writeFileSync(file("phase"), phase), probes, log: () => log, until }),
        endServer: async () => {
          server.kill("SIGTERM");
          await until("stopped view", () => log.includes("STATE stopped"));
        },
        log: () => log, probes,
      });
    } finally {
      running = false; await loop;
      if (!exited(server)) { const closed = once(server, "exit"); server.kill("SIGKILL"); await closed; }
      rmSync(directory, { recursive: true, force: true });
    }
  }

  test("a monitor that waits for its verified server passes the spell, then reports the ended server", async () => {
    await monitored({ stoppedAfter: waiting => waiting ? 8 : 2 }, async ({ hold, endServer, log, probes }) => {
      await hold();
      expect(probes().split("\n").filter(line => line === "slow").length).toBeGreaterThanOrEqual(3);
      expect(log()).not.toContain("STATE stopped");
      await endServer();
      expect(log()).toMatch(/MONITOR free .*\n(?:MONITOR .*\n)*STATE stopped/);
    });
  });

  test("a monitor that stops after two unanswered probes fails the spell", async () => {
    await monitored({ stoppedAfter: () => 2 }, async ({ hold }) => {
      await expect(hold()).rejects.toThrow("a slow verified server was reported stopped");
    });
  });

  test("a spell without a verified listener is no evidence", async () => {
    await monitored({ stoppedAfter: () => 8, listener: "refused" }, async ({ hold }) => {
      await expect(hold()).rejects.toThrow("the monitor met no unanswered probe of its verified server");
    });
  });
});

describe("Mac smoke process cleanup", () => {
  async function fixture(action: (context: ReturnType<typeof contextFor>) => Promise<void>) {
    const context = contextFor(mkdtempSync(join(tmpdir(), "mac-smoke-cleanup-")));
    try { await action(context); }
    finally {
      // Also reap children when testing a broken end(), so a red run leaks none.
      for (const { child } of context.children) if (!exited(child)) child.kill("SIGKILL");
      await Promise.all(context.children.map(({ closed }) => closed));
      for (const { child } of context.children) expect(alive(child.pid)).toBe(false);
      rmSync(context.home, { recursive: true, force: true });
    }
  }

  function contextFor(home: string) {
    const owned = new Map<number, ChildProcess>();
    const cleanupPIDs = new Set<number>();
    const evidenceFilters = new Map<number, number | undefined>();
    const children: { child: ChildProcess; closed: Promise<unknown> }[] = [];
    const options = {
      owned,
      cleanupPIDs,
      evidenceFilters,
      until: async (label: string, check: () => boolean) => {
        const deadline = Date.now() + 5_000;
        while (!check()) {
          assert(Date.now() < deadline, label);
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      },
      run: (command: string, args: string[]) => execFileSync(command, args, { encoding: "utf8", timeout: 5_000 }),
    };
    return {
      home, owned, children, cleanupPIDs, evidenceFilters,
      async start(command = "/bin/sleep", args = ["30"], register = true, detached = false) {
        const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"], detached });
        children.push({ child, closed: new Promise(resolve => child.once("close", resolve)) });
        await once(child, "spawn");
        assert(child.pid && child.pid > 1, "fixture child started");
        if (register) { owned.set(child.pid, child); cleanupPIDs.add(child.pid); }
        return child;
      },
      app(child: ChildProcess, log = "") {
        const directory = join(home, "Library/Logs/Delegatus");
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, `app-fixture-${child.pid}.log`), log);
        return { process: child, pid: child.pid, home };
      },
      end: (entry: unknown) => end(entry, options),
      reapFilters: () => reapEvidenceFilters({ ...options, requireStopped: true }),
    };
  }

  test("final census keeps detached raw children visible after cleanup forgets them", async () => {
    await fixture(async context => {
      const child = await context.start(undefined, undefined, true, true);
      const pid = child.pid!;
      expect(processCensus(context.cleanupPIDs)).toEqual([{ pid, running: true }]);
      await context.end(child);
      expect(context.owned.size).toBe(0);
      expect(processCensus(context.cleanupPIDs)).toEqual([{ pid, running: false }]);
    });
  });

  // Runs 53012473012 and 53012470951: macOS had handed out every PID once, and
  // a later process held the number of a recorded one that was long gone.
  test("final census leaves out a process that started after its PID was recorded", async () => {
    await fixture(async context => {
      const pid = (await context.start()).pid!;
      const recorded = new RecordedPIDs();
      recorded.add(pid);
      expect(processCensus(recorded)).toEqual([{ pid, running: true }]);
      recorded.set(pid, processStart(pid) - 60_000);
      expect(processCensus(recorded)).toEqual([{ pid, running: false, reused: true }]);
      recorded.add(pid);
      expect(processCensus(recorded)).toEqual([{ pid, running: true }]);
      expect(processCensus(recorded, () => NaN)).toEqual([{ pid, running: true }]);
    });
  });

  test("app closure retains native keeper PIDs for the final exit census", async () => {
    await fixture(async context => {
      const app = await context.start();
      const keeper = await context.start(undefined, undefined, false);
      const entry = context.app(app, `LISTENER verified: native keeper PID ${keeper.pid}\nLISTENER native keeper PID ${keeper.pid}\n`);
      await context.end(entry);
      expect(context.cleanupPIDs.has(keeper.pid!)).toBe(true);
      expect(processCensus(context.cleanupPIDs).find(row => row.pid === keeper.pid)?.running).toBe(true);
      expect(keeper.signalCode).toBe(null);
    });
  });

  for (const kind of ["raw child", "app record"]) {
    test(`smoke cleanup terminates and forgets a recorded ${kind}`, async () => {
      await fixture(async context => {
        const child = await context.start();
        const entry = kind === "raw child" ? child : context.app(child);
        await context.end(entry);
        expect(child.signalCode).toBe("SIGTERM");
        expect(alive(child.pid)).toBe(false);
        expect(context.owned.size).toBe(0);
        await context.end(entry);
      });
    });

    test(`smoke cleanup forgets an already exited ${kind}`, async () => {
      await fixture(async context => {
        const child = await context.start();
        const entry = kind === "raw child" ? child : context.app(child);
        const stopped = once(child, "exit");
        child.kill("SIGTERM");
        await stopped;
        await context.end(entry);
        expect(alive(child.pid)).toBe(false);
        expect(context.owned.size).toBe(0);
      });
    });
  }

  test("smoke assertion failure still cleans the app, raw replacement, launcher and server", async () => {
    await fixture(async context => {
      const app = context.app(await context.start());
      const replacement = await context.start(undefined, undefined, true, true);
      const launcher = await context.start(undefined, undefined, true, true);
      const server = await context.start(undefined, undefined, true, true);
      const failure = new assert.AssertionError({ message: "fixture readiness assertion" });
      let observed;
      try {
        try { throw failure; }
        finally {
          await context.end(app);
          await context.end(replacement);
          await context.end(launcher);
          await context.end(server);
        }
      } catch (error) { observed = error; }
      expect(observed).toBe(failure);
      expect(context.owned.size).toBe(0);
      expect(processCensus(context.cleanupPIDs).every(row => !row.running)).toBe(true);
      for (const { child } of context.children) {
        expect(child.signalCode).toBe("SIGTERM");
        expect(alive(child.pid)).toBe(false);
      }
    });
  });

  test("smoke app cleanup reaps its recorded evidence filter when no launcher started", async () => {
    await fixture(async context => {
      const child = await context.start();
      const filter = await context.start("/usr/bin/sed", process.platform === "darwin" ? ["-l", "-e", ""] : ["-l", "0", "-e", ""], false);
      const peer = await context.start(undefined, undefined, false);
      const app = context.app(child, `EVIDENCE-FILTER pid ${filter.pid}\n`);
      context.app(peer, `EVIDENCE-FILTER pid ${peer.pid}\n`);
      await context.end(app);
      expect(child.signalCode).toBe("SIGTERM");
      expect(filter.signalCode).toBe("SIGTERM");
      expect(alive(filter.pid)).toBe(false);
      expect(alive(peer.pid)).toBe(true);
      expect(context.owned.size).toBe(0);
      expect(processCensus(context.cleanupPIDs)).toEqual([child.pid!, filter.pid!].sort((a, b) => a - b).map(pid => ({ pid, running: false })));
    });
  });

  test("smoke app exit preserves the live launcher's filter until final teardown", async () => {
    await fixture(async context => {
      const child = await context.start();
      const filter = await context.start("/usr/bin/sed", process.platform === "darwin" ? ["-l", "-e", ""] : ["-l", "0", "-e", ""], false);
      const launcher = await context.start();
      const app = context.app(child, `EVIDENCE-FILTER pid ${filter.pid}\nAPP-LAUNCHER pid ${launcher.pid}\n`);
      await context.end(app);
      expect(alive(child.pid)).toBe(false);
      expect(alive(launcher.pid)).toBe(true);
      expect(alive(filter.pid)).toBe(true);
      expect(context.evidenceFilters.get(filter.pid!)).toBe(launcher.pid);
      await expect(context.reapFilters()).rejects.toThrow("must exit before evidence filter cleanup");
      expect(alive(filter.pid)).toBe(true);
      await context.end(launcher);
      await context.reapFilters();
      expect(filter.signalCode).toBe("SIGTERM");
      expect(context.evidenceFilters.size).toBe(0);
      expect(processCensus(context.cleanupPIDs).every(row => !row.running)).toBe(true);
    });
  });

  test("smoke filter cleanup accepts its natural exit after the launcher stops", async () => {
    await fixture(async context => {
      const child = await context.start();
      const filter = await context.start("/usr/bin/sed", process.platform === "darwin" ? ["-l", "-e", ""] : ["-l", "0", "-e", ""], false);
      const launcher = await context.start();
      await context.end(context.app(child, `EVIDENCE-FILTER pid ${filter.pid}\nAPP-LAUNCHER pid ${launcher.pid}\n`));
      expect(alive(filter.pid)).toBe(true);
      const closed = once(filter, "exit");
      filter.stdin!.end();
      await closed;
      await context.end(launcher);
      await context.reapFilters();
      expect(filter.exitCode).toBe(0);
      expect(filter.signalCode).toBe(null);
      expect(context.evidenceFilters.size).toBe(0);
    });
  });

  for (const kind of ["unrelated command", "sed argument decoy"]) test(`smoke app cleanup refuses a filter PID with ${kind}`, async () => {
    await fixture(async context => {
      const child = await context.start();
      const peer = kind === "sed argument decoy"
        ? await context.start("/bin/sh", ["-c", "read fixture", "/usr/bin/sed", "-l", "fixture"], false)
        : await context.start(undefined, undefined, false);
      await expect(context.end(context.app(child, `EVIDENCE-FILTER pid ${peer.pid}\n`))).rejects.toThrow("belongs to this app fixture");
      expect(alive(child.pid)).toBe(false);
      expect(alive(peer.pid)).toBe(true);
      expect(context.owned.size).toBe(0);
    });
  });

  test("smoke cleanup ignores an unowned raw child and absent entries", async () => {
    await fixture(async context => {
      const peer = await context.start(undefined, undefined, false);
      await context.end(peer);
      await context.end(undefined);
      expect(alive(peer.pid)).toBe(true);
      expect(context.owned.size).toBe(0);
    });
  });
});
