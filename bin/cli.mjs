#!/usr/bin/env bun

import "./launcher-inherited-children.mjs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { constants, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { agentStartupMessage } from "./agent-binaries.mjs";
import { boundedWait, childStopGraceMs, FULL_STOP_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS, shutdownTimeoutMs, STANDBY_DRAIN_MS, launcherStartupDeadline, rollbackSelectionMatches, startupHandoffSucceeded, STOP_TIMEOUT_MS, switchDeadline, SWITCH_OVERRUN, TERMINAL_BOOTSTRAP_TIMEOUT_MS, VIEWER_PAGE_CHECK_TIMEOUT_MS, writeLauncherRefusal } from "./launcher-deadline.mjs";

/* The checkout may be older than this file. No checkout sibling is linked
   until the release decision has completed. */
for (const name of Object.keys(process.env)) {
  if (!name.startsWith("DELEGATUS_") || name.length === 10) continue;
  const old = `LLV_${name.slice(10)}`;
  if (process.env[old] !== undefined && process.env[old] !== process.env[name]) {
    console.warn(`[delegatus] ${name} and ${old} are both set and differ; using ${name}.`);
  }
  process.env[old] = process.env[name];
  delete process.env[name];
}

let detectTailscale, getToken, OPERATOR_HINT, OPERATOR_PATTERN, phoneAccessFlagPath,
  readPhoneAccessFlag, readStatus, serveTailscale, serveBackground, TailscaleError;
let browserOpenCommand, cliRuntimeHostConfig, cliRuntimeHostEnvironment,
  newlyBoundNonLoopbackAddress, readNonLoopbackBindState, viewerChildProcessOptions,
  viewerServerBunRuntime, viewerExitStatus, runtimeHostStartupProgress, waitForRuntimeHostStartup;
let createLauncherRecord, exitError, hostEntrypoint, installedRelease, isGitCheckout,
  waitForViewerReadiness, releaseHasRevisionReadiness, accessKeyCanRoundTrip, waitForPageAndChunk, createReadinessJournal, selfUpdatePaths, watchRestartRequests, runtimeHostStartIdentity, readLauncherStartIdentity;
let probeHeadersFrom, viewerBootGateKey, findLegacySystemdUnits, legacySystemdNotice, linkSkills;
let createRelaunch, relaunch;
let assertLauncherAvailable, ensureWebPortFree, takeOverOrphanHost;
let lockLauncherStartup;
let retireTelegramConnector, retireViewerGroup, retireViewerHelpers, viewerGeneration, viewerGenerationSpawnOptions;
let stopStartedProcesses;

/* The launcher is one of the process kinds that may resolve the operator's own
   config and state directories (#1905); everything it starts inherits the
   claim, and the Viewer child below upgrades it to `viewer`. Set it before any
   state is read so the claim is never late. */
if (!process.env.LLV_STATE_OWNER) process.env.LLV_STATE_OWNER = "launcher";

const DEFAULT_PORT = 8898;
const DEFAULT_HOSTNAME = "127.0.0.1";
const VIEWER_READINESS_SILENCE_MS = 90_000;
const WEB_RECOVERY_TIMEOUT_MS = 10 * 60_000;
const RUNTIME_HOST_RESTART_BASE_MS = 500;
const RUNTIME_HOST_RESTART_MAX_MS = 10_000;
const RUNTIME_HOST_STABLE_UPTIME_MS = 30_000;

const cliPath = fileURLToPath(import.meta.url);
const cliDir = dirname(cliPath);
const LAUNCHER_HANDOFF_PROTOCOL = "delegatus-checkout-launcher-v2";
// Viewer can inspect a release before loading its first capable launcher.
const LAUNCHER_RELAUNCH_PROTOCOL = "delegatus-launcher-relaunch-v1";
const launcherCheckout = process.env.LLV_LAUNCHER_REEXEC === "1" ? (process.env.LLV_LAUNCHER_INSTALL_ROOT || process.env.LLV_LAUNCHER_CHECKOUT) : undefined;

/* Dependency-free CLI localization: English by default, Ukrainian when
   LLV_LANG=uk or the locale (LC_ALL/LANG) is a uk_* / uk.* variant. */
function detectLang() {
  const explicit = (process.env.LLV_LANG || "").toLowerCase();
  if (explicit === "uk" || explicit === "en") return explicit;
  const loc = (process.env.LC_ALL || process.env.LANG || "").toLowerCase();
  return loc === "uk" || loc.startsWith("uk_") || loc.startsWith("uk.") ? "uk" : "en";
}

const LANG = detectLang();

const MESSAGES = {
  en: {
    usage: () => `Usage: delegatus [options]

  delegatus doctor [--json] [--port <n>]  Read-only onboarding diagnostics
  delegatus memory-profile format         Show the private profile file format

Options:
  -p, --port <n>       Port for the local server (default ${DEFAULT_PORT})
  -H, --hostname <h>   Bind address (default ${DEFAULT_HOSTNAME})
      --tailscale      Access over Tailscale
                       (also on while ${phoneAccessFlagPath()} exists; the
                       setup guide's phone step writes it)
      --no-open        Don't open the browser
      --new-token      Create a new access key
      --new-operator-token  Rotate the operator spawn capability
  -v, --version        Show the version
  -h, --help           Show this help

Commands:
  service install [--port <n>]  Start Delegatus at login (opt-in)
  service restart      Apply login service changes and keep running agents
  service stop         Stop the login service and its agents
  service remove       Remove the login service
  stop --all           Stop the Viewer, the runtime host and every agent
                       host Delegatus started`,
    badPort: (value) => `Invalid port: ${value}`,
    flagNeedsValue: (flag) => `Option ${flag} requires a value.`,
    hostnameNeedsValue: () => "Option --hostname requires a value.",
    unknownOption: (arg) => `Unknown option: ${arg}`,
    noPackageJson: () => "Couldn't find package.json for delegatus-cli.",
    readPackageJsonErr: (detail) => `Couldn't read package.json: ${detail}`,
    readPackageJsonErrGeneric: () => "Couldn't read package.json.",
    noServer: () => "No standalone server.js or local next found.",
    portBusy: (port) => `Port ${port} is busy. Try: bunx delegatus-cli --port ${port + 1}`,
    serverStartFail: (detail) => `Couldn't start the server: ${detail}`,
    serverStartupSilent: (seconds) => `The server made no startup progress for ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
    serverStartupBudget: () => "The server reached its startup deadline.",
    serverStartupProgress: (phase, progress) => `[${phase ?? "HTTP readiness"}] Last progress: ${progress ?? "none"}.`,
    starting: () => "  Starting Delegatus…",
    gated: (url) => `  Delegatus is running at ${url} Access key required. Open it in a browser already signed in.`,
    bannerOpened: (url) => `  Opened:    ${url}`,
    bannerOpening: (url) => `  Opening:   ${url}`,
    bannerOpenUrl: (url) => `  Open ${url} in your browser.`,
    bannerReads: () => "  Reads logs from ~/.claude/projects, ~/.codex/sessions, ~/.copilot/session-state.",
    bannerStop: () => "  Ctrl+C — stop.  --tailscale — access from your phone.",
    tsLinkWarn: () => "  The link contains an access key — don't forward it to others.",
    tsCookie: () => "  After the first open the key is stored in a cookie for 30 days.",
    nonLocalWarn: () => "Warning: a non-local address exposes the viewer to the network, so access-key mode is forced on.",
    unexpectedNonLocalBind: (address) => `The server bound ${address} even though loopback was requested. Startup was stopped before the viewer could remain exposed.`,
    bindCheckFail: (detail) => `Couldn't verify the server bind: ${detail}. Startup was stopped.`,
    bindCheckSkipped: (addresses) => `Warning: the exposure check skipped addresses this machine would not answer for: ${addresses}.`,
    serverNotReady: () => "Server not ready.",
    runtimeHostEntryMissing: () => "The runtime host is missing from this install. Reinstall delegatus-cli and try again.",
    runtimeHostStartFail: (detail) => `Couldn't start the structured runtime host: ${detail}`,
    runtimeHostTimeout: (socketPath, elapsed, progress, silent, ceiling) => `the runtime host timed out while starting after ${elapsed}ms (${ceiling ? "startup ceiling" : "no startup progress"}); socket ${socketPath}; last progress: ${progress ?? "none"}, ${silent}ms ago`,
    runtimeHostExited: (detail, elapsed = null) => `the runtime host exited before its socket was ready${elapsed === null ? "" : ` (elapsed: ${Math.round(elapsed)}ms)`}${detail ? `: ${detail}` : ""}`,
    runtimeHostOwnerMismatch: (ownerPid, childPid) => `the runtime host socket is owned by pid ${ownerPid}, while this CLI spawned pid ${childPid}; stop the other delegatus instance for this installation and try again`,
    runtimeHostRestart: (delay, detail) => `[runtime host] ${detail}; restarting in ${delay}ms`,
    webRestartFailed: (detail) => `[web] restart failed, the runtime host keeps running: ${detail}`,
    webProbeRefused: (detail) => `the readiness probe could not authenticate (${detail}), so the release serving before the restart was kept`,
    runtimeHostRestartFail: (detail) => `[runtime host] restart failed: ${detail}`,
    phoneAccessSkipped: (detail) => `Phone access is turned on in the setup guide, and Tailscale is not ready, so this start is local only:\n${detail}`,
    phoneAccessUngated: (detail) => `Warning: the access key could not be read, so this start asks no key: ${detail}`,
    phoneServeFailed: (detail) => `Phone access is turned on in the setup guide, and publishing in the tailnet failed: ${detail}`,
  },
  uk: {
    usage: () => `Використання: delegatus [опції]

  delegatus doctor [--json] [--port <n>]  Діагностика онбордингу лише для читання
  delegatus memory-profile format         Показати формат файлів приватного профілю

Опції:
  -p, --port <n>       Порт для локального сервера (типово ${DEFAULT_PORT})
  -H, --hostname <h>   Адреса прив'язки (типово ${DEFAULT_HOSTNAME})
      --tailscale      Доступ через Tailscale
                       (також увімкнено, поки існує ${phoneAccessFlagPath()};
                       його записує крок «Телефон» посібника з налаштування)
      --no-open        Не відкривати браузер
      --new-token      Створити новий ключ доступу
      --new-operator-token  Оновити операторський ключ запуску агентів
  -v, --version        Показати версію
  -h, --help           Показати довідку

Команди:
  service install [--port <n>]  Запускати Delegatus під час входу
  service restart      Застосувати зміни служби зі збереженням агентів
  service stop         Зупинити службу входу та її агентів
  service remove       Видалити службу входу
  stop --all           Зупинити Viewer, runtime host і кожен хост агента,
                       який запустив Delegatus`,
    badPort: (value) => `Некоректний порт: ${value}`,
    flagNeedsValue: (flag) => `Опція ${flag} потребує значення.`,
    hostnameNeedsValue: () => "Опція --hostname потребує значення.",
    unknownOption: (arg) => `Невідома опція: ${arg}`,
    noPackageJson: () => "Не вдалося знайти package.json для delegatus-cli.",
    readPackageJsonErr: (detail) => `Не вдалося прочитати package.json: ${detail}`,
    readPackageJsonErrGeneric: () => "Не вдалося прочитати package.json.",
    noServer: () => "Не знайдено standalone server.js або локальний next.",
    portBusy: (port) => `Порт ${port} зайнятий. Спробуйте: bunx delegatus-cli --port ${port + 1}`,
    serverStartFail: (detail) => `Не вдалося запустити сервер: ${detail}`,
    serverStartupSilent: (seconds) => `Запуск сервера не просувався протягом ${seconds} с.`,
    serverStartupBudget: () => "Сервер вичерпав час на запуск.",
    serverStartupProgress: (phase, progress) => `[${phase ?? "готовність HTTP"}] Останній поступ: ${progress ?? "немає"}.`,
    starting: () => "  Запускаємо Delegatus…",
    gated: (url) => `  Delegatus працює за адресою ${url} Потрібен ключ доступу. Відкрийте адресу в браузері, де ви вже ввійшли.`,
    bannerOpened: (url) => `  Відкрито:  ${url}`,
    bannerOpening: (url) => `  Відкриваю: ${url}`,
    bannerOpenUrl: (url) => `  Відкрийте ${url} у браузері.`,
    bannerReads: () => "  Читає логи з ~/.claude/projects, ~/.codex/sessions, ~/.copilot/session-state.",
    bannerStop: () => "  Ctrl+C — зупинити.  --tailscale — доступ з телефона.",
    tsLinkWarn: () => "  Посилання містить ключ доступу — не пересилайте його стороннім.",
    tsCookie: () => "  Після першого відкриття ключ зберігається у cookie на 30 днів.",
    nonLocalWarn: () => "Увага: нелокальна адреса відкриває viewer для мережі, тому режим ключа доступу увімкнено примусово.",
    unexpectedNonLocalBind: (address) => `Сервер прив'язався до ${address}, хоча було запитано локальну адресу. Запуск зупинено, щоб viewer не залишився відкритим у мережу.`,
    bindCheckFail: (detail) => `Не вдалося перевірити адресу сервера: ${detail}. Запуск зупинено.`,
    bindCheckSkipped: (addresses) => `Увага: перевірка на відкритість пропустила адреси, на які ця машина не відповідає: ${addresses}.`,
    serverNotReady: () => "Сервер не готовий.",
    runtimeHostEntryMissing: () => "У цьому пакеті немає runtime host. Перевстановіть delegatus-cli і повторіть спробу.",
    runtimeHostStartFail: (detail) => `Не вдалося запустити structured runtime host: ${detail}`,
    runtimeHostTimeout: (socketPath, elapsed, progress, silent, ceiling) => `runtime host перевищив час запуску: ${elapsed} мс (${ceiling ? "граничний час запуску" : "немає поступу запуску"}); сокет ${socketPath}; останній поступ: ${progress ?? "відсутній"}, ${silent} мс тому`,
    runtimeHostExited: (detail, elapsed = null) => `runtime host завершився до готовності сокета${elapsed === null ? "" : ` (минуло: ${Math.round(elapsed)} мс)`}${detail ? `: ${detail}` : ""}`,
    runtimeHostOwnerMismatch: (ownerPid, childPid) => `сокетом runtime host володіє процес ${ownerPid}, а цей CLI запустив процес ${childPid}; зупиніть інший delegatus для цієї інсталяції та повторіть спробу`,
    runtimeHostRestart: (delay, detail) => `[runtime host] ${detail}; повторний запуск за ${delay} мс`,
    webRestartFailed: (detail) => `[web] перезапуск не вдався, runtime host працює далі: ${detail}`,
    webProbeRefused: (detail) => `перевірка готовності не пройшла автентифікацію (${detail}), тому лишився реліз, що працював до перезапуску`,
    runtimeHostRestartFail: (detail) => `[runtime host] помилка повторного запуску: ${detail}`,
    phoneAccessSkipped: (detail) => `Доступ із телефона увімкнено в посібнику з налаштування, але Tailscale не готовий, тому цей запуск лише локальний:\n${detail}`,
    phoneAccessUngated: (detail) => `Увага: не вдалося прочитати ключ доступу, тому цей запуск не питає ключа: ${detail}`,
    phoneServeFailed: (detail) => `Доступ із телефона увімкнено в посібнику з налаштування, але опублікувати в tailnet не вдалося: ${detail}`,
  },
};

const m = MESSAGES[LANG];

/* A newcomer's terminal shows the banner and the URL first (#2168). What the
   children write before the banner is held and follows it, and Next's own
   startup lines (its version, "Local:", "Ready in") are dropped: the banner
   includes the access key only on an interactive terminal.
   DELEGATUS_DEBUG=1 keeps Next's lines, and it is also what lets the children
   print their startup diagnostics (`src/lib/startupDiagnostics.ts`). An error
   is never dropped: it waits for the banner, or for the launcher to fail. */
const NEXT_STARTUP_PREFIXES = ["▲ Next.js ", "- Local:", "- Network:", "- Environments:", "- Experiments:", "✓ Starting", "✓ Ready in", "✓ Running next.config"];
const TERMINAL_DIAGNOSTIC_PREFIXES = ["[viewer loop-gap] ", "[performance summary] ", "[state transaction-hold] ", "[viewer startup phase] "];
const HELD_OUTPUT_LIMIT_BYTES = 1024 * 1024;
/* The name `src/lib/startupDiagnostics.ts` reads. */
const QUIET_DIAGNOSTICS_ENV = "LLV_QUIET_DIAGNOSTICS";
/* The name `src/lib/viewerLoopMonitor.ts` reads. */
const LOOP_DIAGNOSTICS_ENV = "LLV_LOOP_DIAGNOSTICS";

/* Only the prefix is needed to classify a line. A malformed/very long prefix
   is forwarded after this bound, so unknown output cannot grow an unbounded
   unfinished line or hide a real error. */
const OUTPUT_PREFIX_LIMIT = 256;

function outputDisposition(line) {
  const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
  const next = plain.trimStart();
  const diagnostics = process.env.JOURNAL_STREAM === undefined ? TERMINAL_DIAGNOSTIC_PREFIXES : [];
  if (NEXT_STARTUP_PREFIXES.some(prefix => next.startsWith(prefix))
    || diagnostics.some(prefix => plain.startsWith(prefix))) return "drop";
  if (NEXT_STARTUP_PREFIXES.some(prefix => prefix.startsWith(next))
    || diagnostics.some(prefix => prefix.startsWith(plain))
    || /\x1b(?:\[[0-9;]*)?$/.test(plain)) return null;
  return "pass";
}

function createStartupOutput() {
  const held = [];
  const tails = { stdout: "", stderr: "" };
  const sources = new Set();
  let failureFile = null;
  let failureRevision = null;
  let heldBytes = 0;
  let released = false;
  let debug = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const [stream, text] of held.splice(0)) stream.write(text);
    heldBytes = 0;
  };
  const emit = (stream, text) => {
    if (!text.length) return;
    if (released) {
      stream.write(text);
      return;
    }
    held.push([stream, text]);
    heldBytes += Buffer.byteLength(text);
    if (heldBytes > HELD_OUTPUT_LIMIT_BYTES) release();
  };
  return {
    finish() {
      for (const source of sources) source.finish();
      release();
    },
    setFailureFile(file, revision) { failureFile = file; failureRevision = revision; },
    persistFailure() {
      if (!failureFile) return;
      mkdirSync(dirname(failureFile), { recursive: true });
      const temporary = `${failureFile}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ pid: process.pid, capturedAt: new Date().toISOString(), revision: failureRevision, ...tails }) + "\n", { mode: 0o600 });
      renameSync(temporary, failureFile);
    },
    setDebug(value) {
      debug = value;
    },
    /* One framer per producing pipe, recreated for every child generation.
       Closed pipes remove their state instead of accumulating retired hosts. */
    source(stream, input) {
      const channel = stream === process.stderr ? "stderr" : "stdout";
      const decoder = new StringDecoder("utf8");
      let prefix = "";
      let disposition = null;
      let finished = false;
      const consume = (text) => {
        let offset = 0;
        while (offset < text.length) {
          const newline = text.indexOf("\n", offset);
          const end = newline < 0 ? text.length : newline + 1;
          if (disposition === null) {
            const take = Math.min(end - offset, OUTPUT_PREFIX_LIMIT - prefix.length);
            prefix += text.slice(offset, offset + take);
            offset += take;
            disposition = outputDisposition(prefix);
            if (disposition === null && (prefix.length === OUTPUT_PREFIX_LIMIT || offset === newline + 1)) disposition = "pass";
            if (disposition !== null) {
              // Keep any surrogate pair crossing the prefix bound in one write.
              if (disposition === "pass") emit(stream, prefix + text.slice(offset, end));
              prefix = "";
              offset = end;
            }
          } else {
            if (disposition === "pass") emit(stream, text.slice(offset, end));
            offset = end;
          }
          if (newline >= 0 && offset === end) disposition = null;
        }
      };
      const source = {
        write(chunk) {
          if (finished) return;
          tails[channel] = (tails[channel] + String(chunk)).slice(-32 * 1024);
          if (debug) emit(stream, chunk);
          else consume(decoder.write(chunk));
        },
        finish() {
          if (finished) return;
          finished = true;
          consume(decoder.end());
          if (prefix && outputDisposition(prefix) !== "drop") emit(stream, prefix);
          prefix = "";
          sources.delete(source);
        },
      };
      sources.add(source);
      input?.once("end", () => source.finish());
      input?.once("close", () => source.finish());
      if (!input) source.finish();
      return source;
    },
    release,
  };
}

const startupOutput = createStartupOutput();
process.once("exit", () => startupOutput.finish());

function usage() {
  return m.usage();
}

function fail(message) {
  throw new Error(message);
}

async function exitWithFailure(message) {
  if (relaunch?.hasTrial()) {
    // Exec rollback replaces this process and never reaches its exit handler.
    try { startupOutput.persistFailure(); }
    catch { console.error("[self-update] could not persist candidate startup output; continuing rollback"); }
    startupOutput.release();
    await relaunch.failed(message);
  }
  await stopStartedProcesses?.();
  startupOutput.release();
  console.error(message);
  process.exit(1);
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    fail(m.badPort(value));
  }
  return port;
}

function requireValue(args, index, flag) {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    fail(m.flagNeedsValue(flag));
  }
  return value;
}

function parseArgs(args) {
  const options = {
    port: DEFAULT_PORT,
    hostname: DEFAULT_HOSTNAME,
    tailscale: false,
    noOpen: false,
    newToken: false,
    newOperatorToken: false,
    help: false,
    version: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "-p" || arg === "--port") {
      const value = requireValue(args, index, arg);
      options.port = parsePort(value);
      index += 1;
    } else if (arg.startsWith("--port=")) {
      options.port = parsePort(arg.slice("--port=".length));
    } else if (arg === "-H" || arg === "--hostname") {
      options.hostname = requireValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--hostname=")) {
      const value = arg.slice("--hostname=".length);
      if (!value) {
        fail(m.hostnameNeedsValue());
      }
      options.hostname = value;
    } else if (arg === "--tailscale") {
      options.tailscale = true;
    } else if (arg === "--no-open") {
      options.noOpen = true;
    } else if (arg === "--new-token") {
      options.newToken = true;
    } else if (arg === "--new-operator-token") {
      options.newOperatorToken = true;
    } else if (arg === "-v" || arg === "--version") {
      options.version = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      fail(m.unknownOption(arg));
    }
  }

  return options;
}

function isLoopbackHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

function findPackageRoot(startDir) {
  let currentDir = startDir;

  while (true) {
    const packageJsonPath = join(currentDir, "package.json");
    if (existsSync(packageJsonPath)) {
      return currentDir;
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      fail(m.noPackageJson());
    }
    currentDir = parentDir;
  }
}

function readPackageJson(packageRoot) {
  const packageJsonPath = join(packageRoot, "package.json");
  try {
    return JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch (error) {
    fail(
      error instanceof Error
        ? m.readPackageJsonErr(error.message)
        : m.readPackageJsonErrGeneric(),
    );
  }
}

function resolveServer(packageRoot, hostname) {
  const bunRuntime = viewerServerBunRuntime();
  const commandFor = (command, args, bunEntry = command, bunArgs = args) => bunRuntime
    ? { command: bunRuntime, args: ["--bun", bunEntry, ...bunArgs] }
    : { command, args };
  const publishedStandalone = join(packageRoot, "dist", "standalone", "server.js");
  if (existsSync(publishedStandalone)) {
    const launch = commandFor(process.execPath, [publishedStandalone], publishedStandalone, []);
    return {
      ...launch,
      cwd: join(packageRoot, "dist", "standalone"),
      label: "server.js",
    };
  }

  const repoStandalone = join(packageRoot, ".next", "standalone", "server.js");
  if (existsSync(repoStandalone)) {
    const launch = commandFor(process.execPath, [repoStandalone], repoStandalone, []);
    return {
      ...launch,
      cwd: join(packageRoot, ".next", "standalone"),
      label: "server.js",
    };
  }

  /* `node_modules/.bin/next` is a shell shim, and on Windows the installer
     writes `next.cmd` / `next.ps1` / `next.exe` instead of an extension-less
     file — so this probe found nothing there and a checkout could not start at
     all. Next's own entry point is an ordinary JavaScript file on every
     platform, and it is what the Bun runtime below actually runs. */
  const nextBin = [
    join(packageRoot, "node_modules", ".bin", "next"),
    join(packageRoot, "node_modules", "next", "dist", "bin", "next"),
  ].find((candidate) => existsSync(candidate));
  if (!nextBin) {
    fail(m.noServer());
  }

  return {
    ...commandFor(nextBin, ["start", "--hostname", hostname]),
    cwd: packageRoot,
    label: "next start",
  };
}

function buildChildEnv(options, runtime, packageRoot, runtimeHostEnvironment, extraEnv = {}) {
  const env = {
    ...runtimeHostEnvironment,
    ...extraEnv,
    /* This child IS the serving Viewer: it alone may run the state-mutating
       startup steps (imports, migrations, backups) that #1905 fenced off. */
    LLV_STATE_OWNER: "viewer",
    PORT: String(options.port),
    // zsh exports HOSTNAME with the machine name on this user's machine; setting it here keeps standalone bound to the requested address.
    HOSTNAME: options.hostname,
  };

  // The standalone server runs with cwd inside dist/standalone, so the
  // Telegram connector assets (issue #1059) are pinned to the package root
  // explicitly; a pre-set override always wins.
  const telegramVendor = join(packageRoot, "vendor", "telegram-mcp");
  if (!env.LLV_TELEGRAM_VENDOR_DIR && existsSync(telegramVendor)) {
    env.LLV_TELEGRAM_VENDOR_DIR = telegramVendor;
  }
  const telegramBridge = join(packageRoot, "bin", "telegram-login-bridge.py");
  if (!env.LLV_TELEGRAM_BRIDGE && existsSync(telegramBridge)) {
    env.LLV_TELEGRAM_BRIDGE = telegramBridge;
  }
  const telegramServerBridge = join(packageRoot, "bin", "telegram-mcp-server.py");
  if (!env.LLV_TELEGRAM_SERVER_BRIDGE && existsSync(telegramServerBridge)) {
    env.LLV_TELEGRAM_SERVER_BRIDGE = telegramServerBridge;
  }
  const telegramSessionReader = join(packageRoot, "bin", "telegram-session-reader.mjs");
  if (!env.LLV_TELEGRAM_SESSION_READER && existsSync(telegramSessionReader)) {
    env.LLV_TELEGRAM_SESSION_READER = telegramSessionReader;
  }
  const telegramProvisioner = join(packageRoot, "bin", "provision-telegram-connector.mjs");
  if (!env.LLV_TELEGRAM_PROVISIONER && existsSync(telegramProvisioner)) {
    env.LLV_TELEGRAM_PROVISIONER = telegramProvisioner;
  }

  /* A local-only start never advertises a tailnet link it inherited from the
     shell that launched it. */
  if (runtime.tailnetSkipped) {
    delete env.LLV_TOKEN;
    delete env.LLV_TS_HOST;
    delete env.LLV_TS_URL;
  }

  if (runtime.llvToken) {
    env.LLV_TOKEN = runtime.llvToken;
  }

  if (runtime.llvTsHost) {
    env.LLV_TS_HOST = runtime.llvTsHost;
  }

  if (runtime.tailnetUrl) {
    env.LLV_TS_URL = runtime.tailnetUrl;
  }

  if (options.newOperatorToken) {
    env.LLV_ROTATE_OPERATOR_SPAWN_CAPABILITY = "1";
  }

  return env;
}

/* `launch.restarting` marks a web process started by a self-update restart
   (#2007): until it is ready, its exit is the restart's failure to handle,
   never a reason to stop the whole launcher. */
/* Everything an exited Viewer generation started that is not an agent: its
   Telegram connector, its leased and recorded helpers, and every process left
   in the process group it led. All of it must be gone before this launcher
   starts the next Viewer or exits and the service manager starts the next
   generation: with KillMode=process, a process left in the service's cgroup
   makes systemd reuse that old cgroup path (2026-10-10). */
async function retireViewerGeneration(stateDirectory, generation) {
  if (!generation) return;
  const owners = [generation];
  const [connector, helpers, group] = await Promise.all([
    stateDirectory ? retireTelegramConnector(stateDirectory, owners) : "none",
    stateDirectory ? retireViewerHelpers(stateDirectory, owners) : { survived: [] },
    retireViewerGroup(generation),
  ]);
  if (connector === "survived") console.error("[delegatus] the Telegram connector did not stop with the Viewer");
  if (helpers.survived.length) console.error(`[delegatus] helpers did not stop with the Viewer: ${helpers.survived.join(", ")}`);
  if (group.survived.length) console.error(`[delegatus] processes did not stop with the Viewer: ${group.survived.join(", ")}`);
}

function startServer(server, options, runtime, tailscaleProcessRef, runtimeHostSupervisor, packageRoot, runtimeHostEnvironment, launch = {}) {
  /* The Viewer leads a process group of its own: its generation, which every
     non-agent process it starts stays in, and which is retired when it exits,
     however it exits. Agents start detached and outlive it. */
  const child = spawn(server.command, server.args, viewerGenerationSpawnOptions(viewerChildProcessOptions({
    cwd: server.cwd,
    env: buildChildEnv(options, runtime, packageRoot, runtimeHostEnvironment, launch.extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
  })));
  const generation = viewerGeneration(child.pid);

  const state = {
    relayStateDirectory: launch.stateDirectory,
    sawAddressInUse: false,
    stopping: false,
    restarting: launch.restarting === true,
    startIdentity: child.pid ? readLauncherStartIdentity(child.pid) : null,
    /* Settles once this Viewer has exited and its generation is retired. */
    retired: child.pid === undefined ? Promise.resolve() : new Promise((resolve) => {
      child.once("exit", () => {
        retireViewerGeneration(launch.stateDirectory, generation).catch(() => {}).finally(resolve);
      });
    }),
  };

  /* Attached first, so a failed spawn is always reported by it (#2178). A
     restart's spawn failure is that restart's to report: readiness sees it. */
  child.on("error", (error) => {
    state.spawnError = error;
    if (state.restarting) return;
    void exitWithFailure(m.serverStartFail(error.message));
  });

  /* A child that could not be spawned may have no stdio streams at all. */
  const stdout = startupOutput.source(process.stdout, child.stdout);
  const stderr = startupOutput.source(process.stderr, child.stderr);
  child.stdout?.on("data", (chunk) => stdout.write(chunk));
  child.stderr?.on("data", (chunk) => {
    launch.onStartupOutput?.(chunk);
    const text = chunk.toString("utf8");
    if (text.includes("EADDRINUSE")) {
      state.sawAddressInUse = true;
      console.error(m.portBusy(options.port));
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      return;
    }

    stderr.write(chunk);
  });

  child.on("exit", async (code, signal) => {
    if (state.stopping || state.restarting) {
      return;
    }
    if (launch.onUnexpectedExit?.(child) === true) return;

    if (code === 0 && signal === null && launch.onNormalExit) {
      process.exit(await launch.onNormalExit());
    }

    // The server dying on its own (crash, EADDRINUSE) still leaves `tailscale
    // serve` running as our child; stop it through the bounded path (SIGTERM,
    // 2s, SIGKILL) so an unexpected server exit does not orphan the tailnet
    // mapping even when serve ignores SIGTERM.
    if (tailscaleProcessRef?.current) {
      await stopChild(tailscaleProcessRef.current);
    }
    try {
      await boundedWait(Promise.all([runtimeHostSupervisor.stop(), state.retired]), SHUTDOWN_TIMEOUT_MS, "Viewer shutdown timed out");
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }

    if (state.sawAddressInUse) {
      process.exit(1);
    }

    process.exit(viewerExitStatus(code, signal));
  });

  return { child, state };
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function probeRuntimeHost(socketPath) {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ready);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1_000, () => finish(false));
  });
}

function runtimeHostFenceOwner(fencePath) {
  try {
    const owner = JSON.parse(readFileSync(fencePath, "utf8"));
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 1) return null;
    if (typeof owner.startIdentity !== "string" || !owner.startIdentity.startsWith(`${owner.pid}:`)) return null;
    if (typeof owner.acquisitionId !== "string" || owner.acquisitionId.length < 16) return null;
    return owner;
  } catch {
    return null;
  }
}

function runtimeHostExitDetail(processHandle) {
  const { child, state } = processHandle;
  if (state.spawnError) {
    return state.spawnError.code === "ENOENT"
      ? `Bun executable ${state.command} is unavailable (${state.spawnError.message})`
      : `Bun could not launch the host (${state.spawnError.message})`;
  }
  const outcome = child.signalCode ? `signal ${child.signalCode}` : `exit code ${child.exitCode ?? "unknown"}`;
  const lines = state.stderrTail
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  // Bun can put stack frames and its version after the actual bind error.
  const cause = lines.find(line => /\b(?:EACCES|EPERM|ENOENT|ENOTDIR|ENOTSOCK|EADDRINUSE|EADDRNOTAVAIL|ENAMETOOLONG)\b/.test(line))
    ?? lines.find(line => /^(?:error|[A-Za-z]*Error):\s/.test(line));
  const stderr = (cause ? [cause, ...lines.slice(-2).filter(line => line !== cause)] : lines.slice(-3)).join(" | ");
  return stderr ? `${outcome}: ${stderr}` : outcome;
}

/* The fence is a separate name from the endpoint because a Windows endpoint is
   a named pipe with no file to sit beside — see `cliRuntimeHostEndpoint`. */
async function waitForRuntimeHost(socketPath, fencePath, processHandle = null) {
  const startedAt = performance.now();
  const alive = () => {
    if (processHandle?.state.spawnError) {
      throw new Error(runtimeHostExitDetail(processHandle));
    }
    if (processHandle && (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null)) {
      throw new Error(m.runtimeHostExited(runtimeHostExitDetail(processHandle), performance.now() - startedAt));
    }
  };
  await waitForRuntimeHostStartup({
    check: async () => {
      alive();
      const ready = await probeRuntimeHost(socketPath);
      alive();
      if (!ready) return false;
      const owner = runtimeHostFenceOwner(fencePath);
      if (!processHandle) return true;
      if (owner?.pid === processHandle.child.pid) return true;
      if (owner) throw new Error(m.runtimeHostOwnerMismatch(owner.pid, processHandle.child.pid));
      return false;
    },
    progress: () => processHandle
      ? runtimeHostStartupProgress(processHandle.state.startupFile, processHandle.child.pid, processHandle.state.startIdentity)
      : Promise.resolve([]),
    timeout: (elapsed, progress, silent, ceiling) => m.runtimeHostTimeout(socketPath, elapsed, progress, silent, ceiling),
  });
}

/* `hooks.release()` names the release each launch runs from (#2007): the
   installed self-update release, or the package root. The other hooks report
   to the self-update record; none of them decides anything. */
function createRuntimeHostSupervisor(config, bunRuntime, environment, packageRoot, hooks = {}) {
  let current = null;
  let currentRelease = null;
  let restartTimer = null;
  let restartFailures = 0;
  let stopping = false;
  const releaseFor = () => hooks.release?.() ?? { dir: packageRoot, sha: null };

  /* `release`, when given, is the release the retries start (a self-update
     restart whose new and previous releases both failed retries the previous
     one); otherwise each retry reads the installed release. */
  const scheduleRestart = (detail, uptimeMs = 0, release = null) => {
    if (stopping || restartTimer) return;
    restartFailures = uptimeMs >= RUNTIME_HOST_STABLE_UPTIME_MS ? 1 : restartFailures + 1;
    const delay = Math.min(
      RUNTIME_HOST_RESTART_BASE_MS * (2 ** Math.max(0, restartFailures - 1)),
      RUNTIME_HOST_RESTART_MAX_MS,
    );
    console.error(m.runtimeHostRestart(delay, detail));
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void launch(false, release ?? undefined).catch((error) => {
        if (stopping) return;
        const message = error instanceof Error ? error.message : String(error);
        console.error(m.runtimeHostRestartFail(message));
        scheduleRestart(message, 0, release);
      });
    }, delay);
  };

  const spawnHost = (release) => {
    const packaged = release.dir === packageRoot;
    const childEnvironment = cliRuntimeHostEnvironment(environment, config, release.sha);
    const child = spawn(bunRuntime, ["--bun", packaged ? config.entrypoint : hostEntrypoint(release.dir)], viewerChildProcessOptions({
      cwd: release.dir,
      env: childEnvironment,
      stdio: ["ignore", "pipe", "pipe"],
    }));
    const state = {
      command: bunRuntime,
      relayStateDirectory: config.stateDirectory,
      relayDrainMs: STANDBY_DRAIN_MS,
      readyAt: null,
      spawnedAt: Date.now(),
      spawnError: null,
      stderrTail: "",
      stopping: false,
      startIdentity: child.pid ? runtimeHostStartIdentity(child.pid) : null,
      // The host already writes this record; no heartbeat or shared journal
      // reader is needed. Match main.ts's tracked/untracked startup naming.
      startupFile: childEnvironment.LLV_RUNTIME_HOST_STARTUP_TARGET || join(config.stateDirectory, "runtime-host-startup",
        `${childEnvironment.LLV_RUNTIME_HOST_IMAGE && childEnvironment.LLV_RUNTIME_HOST_REVISION && childEnvironment.LLV_RUNTIME_HOST_CONTAINER
          ? childEnvironment.LLV_RUNTIME_HOST_CONTAINER : `legacy-runtime-host-${child.pid}`}.json`),
    };
    /* Before anything else touches the child: a missing Bun is reported as an
       `error` event, and nothing here may throw ahead of the listener that
       turns it into the prerequisite message (#2178). */
    child.once("error", (error) => {
      state.spawnError = error;
    });
    const processHandle = { child, state };
    current = processHandle;
    currentRelease = release;
    hooks.onStarted?.(child, release);
    /* A child that could not be spawned may have no stdio streams at all. */
    const stdout = startupOutput.source(process.stdout, child.stdout);
    const stderr = startupOutput.source(process.stderr, child.stderr);
    child.stdout?.on("data", (chunk) => stdout.write(chunk));
    child.stderr?.on("data", (chunk) => {
      state.stderrTail = `${state.stderrTail}${chunk}`.slice(-8_192);
      stderr.write(chunk);
    });
    child.once("exit", () => {
      if (current !== processHandle || stopping || state.stopping || state.readyAt === null) return;
      hooks.onExit?.(child, state.spawnedAt);
      scheduleRestart(runtimeHostExitDetail(processHandle), Date.now() - state.readyAt);
    });
    return processHandle;
  };

  const launch = async (initial, release = releaseFor()) => {
    const processHandle = spawnHost(release);
    try {
      await waitForRuntimeHost(config.socketPath, config.fencePath, processHandle);
      processHandle.state.readyAt = Date.now();
      if (processHandle.child.exitCode !== null || processHandle.child.signalCode !== null) {
        throw new Error(m.runtimeHostExited(runtimeHostExitDetail(processHandle)));
      }
      hooks.onReady?.(processHandle.child);
    } catch (error) {
      /* A host that ended on its own is reported with its exit; one this
         supervisor had to stop (no socket in time, another fence owner) with
         the reason it was stopped. Either way it is failed, never left
         reading as "starting" under a PID that is gone. */
      const exitedOnItsOwn = processHandle.child.exitCode !== null || processHandle.child.signalCode !== null;
      await stopChild(processHandle);
      hooks.onLaunchFailed?.(processHandle.child, processHandle.state.spawnedAt, exitedOnItsOwn, error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  return {
    async start() {
      if (!existsSync(config.entrypoint)) throw new Error(m.runtimeHostEntryMissing());
      await launch(true);
    },
    async stop() {
      stopping = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (current) await stopChild(current);
    },
    /* A restart the operator asked for from the Update surface (#2007): stop
       the host this supervisor started, start it from the installed release,
       and when that one does not become ready, start the release it replaced.
       When that fails too, the crash backoff takes over and keeps starting
       the previous release, as it does for a host that dies on its own, and
       the restart rejects so the record says it failed. Resolves with the
       release that failed and why when the fallback ran, else null. */
    async restart() {
      if (stopping) return null;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      const previous = current;
      const previousRelease = currentRelease ?? { dir: packageRoot, sha: null };
      if (previous) {
        hooks.onStopping?.();
        await stopChild(previous);
      }
      const attempted = releaseFor();
      try {
        await launch(false, attempted);
        restartFailures = 0;
        return null;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        try {
          await launch(false, previousRelease);
        } catch (fallbackError) {
          const fallbackDetail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          scheduleRestart(`${detail}; the previous release did not start either: ${fallbackDetail}`, 0, previousRelease);
          throw fallbackError;
        }
        return { sha: attempted.sha, detail };
      }
    },
  };
}

/* The key rides in the local link too when this start gates on one: the
   Viewer asks every connection for it, loopback included, and the terminal
   that started it is the one place the operator can read it. */
function localUrl(options, runtime) {
  const host = options.hostname === "::1" ? "[::1]" : options.hostname;
  const key = runtime?.llvToken ? `?k=${runtime.llvToken}` : "";
  return `http://${host}:${options.port}/${key}`;
}

/* `browser` is what `openBrowser` found out: the banner says "Opened" only
   when an opener reported success. */
function printBanner(version, options, runtime, browser, debug) {
  // A pipe or service journal retains everything we print, including QR codes.
  const url = localUrl(options, process.stdout.isTTY ? runtime : undefined);
  if (debug) console.log(`  ✳ Delegatus v${version}`);
  if (runtime.llvToken && !process.stdout.isTTY) console.log(m.gated(url));
  else console.log(browser === "opened" ? m.bannerOpened(url) : browser === "opening" ? m.bannerOpening(url) : m.bannerOpenUrl(url));
  if (debug) console.log(m.bannerReads());
  console.log(agentStartupMessage(LANG));
  if (debug) console.log(m.bannerStop());
}

async function printTailscaleBanner(runtime) {
  if (!runtime.tailnetUrl) {
    return;
  }

  console.log(`  Tailnet:   ${runtime.tailnetUrl}`);
  const qrcodeModule = await import("qrcode-terminal");
  const qrcode = qrcodeModule.default ?? qrcodeModule;
  await new Promise((resolve) => {
    qrcode.generate(runtime.tailnetUrl, { small: true }, (qr) => {
      console.log(qr);
      resolve();
    });
  });
  console.log(m.tsLinkWarn());
  console.log(m.tsCookie());
}

const BROWSER_OPEN_WAIT_MS = 1_500;

/* "opened" when the opener exited 0, "failed" when it could not run or exited
   otherwise (xdg-open with no display), "opening" when it is still running
   after a moment, as an opener that starts the browser itself does. */
function openBrowser(url) {
  const opener = browserOpenCommand(url);
  if (!opener) {
    return Promise.resolve("failed");
  }

  return new Promise((resolve) => {
    /* `windowsHide` keeps the console rundll32 would otherwise flash on the
       desktop; it is inert on every other platform. */
    const child = spawn(opener.command, opener.args, viewerChildProcessOptions({
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    }));
    const timer = setTimeout(() => resolve("opening"), BROWSER_OPEN_WAIT_MS);
    child.once("error", () => {
      clearTimeout(timer);
      resolve("failed");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? "opened" : "failed");
    });
    child.unref();
  });
}

async function stopChild(processHandle) {
  const { child, state } = processHandle;
  state.stopping = true;

  // A failed spawn with no PID created no child to signal or wait for. Node
  // does not guarantee an exit event after a spawn error.
  if (state.spawnError && child.pid === undefined) return;

  if (child.exitCode !== null || child.signalCode !== null) {
    await boundedWait(state.retired, STOP_TIMEOUT_MS, "Viewer retirement timed out");
    return;
  }

  const grace = childStopGraceMs(state.relayStateDirectory, state.relayDrainMs);
  let timeout;
  let onExit;
  try {
    await boundedWait(new Promise((resolve) => {
      timeout = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, grace);

      onExit = () => {
        clearTimeout(timeout);
        resolve();
      };
      child.once("exit", onExit);

      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }), grace > 2000 ? grace + STOP_TIMEOUT_MS : STOP_TIMEOUT_MS, "Launcher child exit was not observed before its deadline");
  } finally {
    clearTimeout(timeout);
    if (onExit) child.removeListener("exit", onExit);
  }
  /* A Viewer is stopped once its generation is retired. */
  await boundedWait(state.retired, STOP_TIMEOUT_MS, "Viewer retirement timed out");
}

/* Stopping the Viewer waits for its generation's retirement (stopChild). */
async function stopAll(serverProcess, tailscaleProcess, runtimeHostSupervisor) {
  await boundedWait(Promise.all([
    serverProcess ? stopChild(serverProcess) : Promise.resolve(),
    tailscaleProcess ? stopChild(tailscaleProcess) : Promise.resolve(),
    runtimeHostSupervisor ? runtimeHostSupervisor.stop() : Promise.resolve(),
  ]), SHUTDOWN_TIMEOUT_MS, "Launcher child shutdown timed out");
}

/* `serverRef.current` is whichever web process runs at shutdown: a
   self-update restart (#2007) replaces the one startup launched. A SIGTERM
   is a full stop unless Delegatus declared it a service restart or the service
   manager is restarting this launcher's unit (bin/restart-intent.mjs). */
function installSignalHandlers(stopProcesses, restartRequested = () => false) {
  let stopping = null;
  const stop = (fullStop = false) => stopping ??= (async () => {
    relaunch?.requestStop();
    try { return await stopProcesses(fullStop); }
    catch (error) {
      console.error(error.message);
      return 1;
    }
  })();
  const shutdown = async (restart = false) => {
    process.exit(await stop(!restart));
  };

  process.on("SIGINT", () => shutdown());
  process.on("SIGTERM", () => {
    let restart = false;
    try { restart = stopping === null && restartRequested(); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
    void shutdown(restart);
  });
  /* The Viewer leads a session of its own and no longer hears the terminal
     hang up: this launcher stops it. */
  process.on("SIGHUP", () => shutdown());
  return stop;
}

async function prepareRuntime(options) {
  const runtime = {
    llvToken: undefined,
    llvTsHost: undefined,
    tailnetUrl: undefined,
    tailscalePath: undefined,
    /* Set when the remembered choice fell back to a local start. */
    tailnetSkipped: false,
  };

  const nonLoopbackBind = !isLoopbackHostname(options.hostname);
  if (nonLoopbackBind) {
    console.error(m.nonLocalWarn());
  }

  if (options.tailscale) {
    let tailscalePath;
    let status;
    try {
      tailscalePath = await detectTailscale();
      status = await readStatus(tailscalePath);
    } catch (error) {
      /* The remembered choice never stops the Viewer from starting: a
         Tailscale that went away since starts locally, and says why. */
      if (!(options.tailscaleFromFlag && error instanceof TailscaleError)) throw error;
      console.error(m.phoneAccessSkipped(error.message));
      options.tailscale = false;
      options.tailscaleFromFlag = false;
      runtime.tailnetSkipped = true;
      /* The gate still goes on. A background mapping a previous tailnet start
         published belongs to tailscaled, not to this process: it resumes when
         tailscaled comes back, and it would otherwise proxy the whole tailnet
         into a Viewer that asks for nothing. The link itself stays unset, so
         nothing advertises an address this start does not serve. */
      try {
        const { token } = await getToken({ rotate: options.newToken });
        runtime.llvToken = token;
      } catch (tokenError) {
        console.error(m.phoneAccessUngated(tokenError instanceof Error ? tokenError.message : String(tokenError)));
      }
      return runtime;
    }
    const { token } = await getToken({ rotate: options.newToken });
    runtime.llvToken = token;
    runtime.llvTsHost = status.dnsName;
    runtime.tailnetUrl = `https://${status.dnsName}/?k=${token}`;
    runtime.tailscalePath = tailscalePath;
    options.hostname = DEFAULT_HOSTNAME;
    return runtime;
  }

  if (nonLoopbackBind) {
    const { token } = await getToken({ rotate: options.newToken });
    runtime.llvToken = token;
  }

  return runtime;
}

async function main() {
  /* `delegatus team …` (sign-in-and-team §5.5): the host's recovery of a
     team's sign-in. It touches the team file only and starts nothing. */
  if (process.argv[2] === "team") {
    const packageRoot = launcherCheckout || findPackageRoot(cliDir);
    const { runTeamCommand } = await import("./team.mjs");
    process.exitCode = await runTeamCommand(process.argv.slice(3), {
      stateDirectory: cliRuntimeHostConfig(packageRoot).stateDirectory,
      port: DEFAULT_PORT,
    });
    return;
  }
  /* `delegatus stop --all`: stops every recorded launcher on this state
     directory, the Viewer and runtime host each started, and every agent host
     the registry records, each by its recorded identity (bin/stop-all.mjs).
     It starts nothing. */
  if (process.argv[2] === "stop") {
    const { runStopCommand } = await import("./stop-all.mjs");
    process.exitCode = await runStopCommand(process.argv.slice(3), {
      stateDirectory: cliRuntimeHostConfig(launcherCheckout || findPackageRoot(cliDir)).stateDirectory,
      lang: LANG,
    });
    return;
  }
  /* `delegatus export` / `delegatus import` (install-memory-transfer §4.2): a
     loopback client of the running Viewer. It starts nothing. */
  if (process.argv[2] === "export" || process.argv[2] === "import") {
    const packageRoot = launcherCheckout || findPackageRoot(cliDir);
    const { runTransferCommand } = await import("./transfer.mjs");
    process.exitCode = await runTransferCommand(process.argv[2], process.argv.slice(3), {
      stateDirectory: cliRuntimeHostConfig(packageRoot).stateDirectory,
    });
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  /* Phone access turned on from the setup guide is remembered as a file; its
     presence stands for --tailscale. */
  if (!options.tailscale && !options.help && !options.version && await readPhoneAccessFlag()) {
    options.tailscale = true;
    options.tailscaleFromFlag = true;
  }
  const packageRoot = launcherCheckout || findPackageRoot(cliDir);
  try {
    linkSkills(packageRoot);
  } catch {
    /* skill linking is best-effort — never block the viewer from starting */
  }
  const packageJson = readPackageJson(packageRoot);
  const version = typeof packageJson.version === "string" ? packageJson.version : "0.0.0";

  if (options.help) {
    console.log(usage());
    return;
  }

  if (options.version) {
    console.log(version);
    return;
  }

  const runtimeHostConfig = cliRuntimeHostConfig(packageRoot);
  const selfUpdate = selfUpdatePaths({
    stateDirectory: runtimeHostConfig.stateDirectory,
    cacheDirectory: process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"),
    installId: runtimeHostConfig.installId,
  });
  const checkout = isGitCheckout(packageRoot);
  const releaseNow = () => installedRelease(selfUpdate.releasePointer, packageRoot);
  // A rejected competing startup must never load or roll back the owner's
  // shared trial. Claim startup custody before creating its controller.
  const startupLock = lockLauncherStartup(selfUpdate.record);
  assertLauncherAvailable(selfUpdate, LANG);
  if (process.stdout.isTTY) console.log(m.starting());
  const refreshPriority = async () => {
    const managedFixture = process.env.NODE_ENV === "test" && Boolean(process.env.LLV_TEST_CPU_PLACEMENT_MEMBERSHIPS);
    if (process.platform !== "linux" || !process.env.INVOCATION_ID && !managedFixture) return;
    try {
      const { refreshLauncherCpuPlacement } = await import("./install-cpu-placement.mjs");
      await refreshLauncherCpuPlacement(packageRoot);
    } catch (error) {
      const fixtureReason = managedFixture && error instanceof Error ? ` ${error.message}` : "";
      console.warn(`[delegatus] Could not verify CPU and disk priority. Check the System panel.${fixtureReason}`);
    }
  };
  // Before starting either serving process, including after a launcher handoff.
  await refreshPriority();
  let record = null;
  let runtimeHostSupervisor = null;
  const tailscaleProcessRef = { current: null };
  const serverRef = { current: null, release: releaseNow() };
  startupOutput.setFailureFile(selfUpdate.startupOutput, serverRef.release.sha);
  let restartRequests = null;
  let webRestartTimer = null;
  let webRecovery = null;
  let webRestartFailures = 0;
  let recoverWeb = null;
  const pauseWebRecovery = () => {
    if (webRestartTimer) clearTimeout(webRestartTimer);
    webRestartTimer = null;
  };
  const probeAccess = () => {
    /* The key the serving Viewer asks for, by the rule its own boot follows:
       the one this launcher hands it, else the key file while the
       phone-access flag or a links gate is present. The files are read on
       every probe, because the Viewer can turn its gate on while this
       launcher keeps running. A key no header can carry never reaches
       fetch: its header error would include the rejected value. */
    const childEnv = buildChildEnv(options, runtime, packageRoot, runtimeHostEnvironment);
    const key = viewerBootGateKey({ ...childEnv, LLV_STATE_DIR: childEnv.LLV_STATE_DIR || runtimeHostConfig.stateDirectory });
    const value = typeof key === "string" ? key : "";
    const headers = probeHeadersFrom(runtimeHostConfig.stateDirectory);
    const accessKeyUnsendable = Boolean(key) && !accessKeyCanRoundTrip(value);
    if (value && !accessKeyUnsendable) headers.authorization = `Bearer ${value}`;
    return { headers, accessKeyUnsendable };
  };
  const probeHeaders = () => probeAccess().headers;
  relaunch = createRelaunch({ paths: selfUpdate, installRoot: packageRoot, entry: cliPath,
    release: serverRef.release, servingRelease: () => serverRef.release, record: {
      set: (...input) => record?.set(...input), remove: () => record?.remove(),
    },
    stop: () => {
      recoverWeb = null;
      pauseWebRecovery();
      return stopAll(serverRef.current, tailscaleProcessRef.current, runtimeHostSupervisor);
    } });
  await relaunch.recoverPending();
  /* Everything started below inherits the choice (#2168). */
  const debug = process.env.LLV_DEBUG === "1";
  startupOutput.setDebug(debug);
  // A captured first run is still a newcomer launch. Journal metadata and an
  // explicit debug request retain service diagnostics, regardless of the TTY.
  const quiet = !debug && process.env.JOURNAL_STREAM === undefined;
  if (quiet) process.env[QUIET_DIAGNOSTICS_ENV] = "1";
  else delete process.env[QUIET_DIAGNOSTICS_ENV];
  /* A packaged install's diagnostics go wherever the person who started it
     sends them, often a file nothing rotates: its children bound the
     loop-gap and performance-summary volume (src/lib/viewerLoopMonitor.ts).
     A checkout, which is how a service runs from its repository, keeps every
     line in its journal as before, and so does DELEGATUS_DEBUG=1. */
  if (!checkout && !debug) process.env[LOOP_DIAGNOSTICS_ENV] = "bounded";
  else delete process.env[LOOP_DIAGNOSTICS_ENV];

  /* Before anything can fail on a port the old unit still holds. */
  const legacyNotice = legacySystemdNotice(findLegacySystemdUnits(), LANG);
  if (legacyNotice) console.error(`${legacyNotice}\n`);
  const { detectOomPolicyNotice } = await import("./oomPolicy.mjs");
  const oomNotice = detectOomPolicyNotice(LANG);
  if (oomNotice) console.error(`${oomNotice}\n`);

  let runtime;
  try {
    runtime = await prepareRuntime(options);
  } catch (error) {
    if (error instanceof TailscaleError) {
      fail(error.message);
    }
    throw error;
  }

  assertLauncherAvailable(selfUpdate, LANG);
  relaunch.assertStarting();
  if (!await ensureWebPortFree(selfUpdate, options.port, runtimeHostConfig.socketPath, options.hostname, packageRoot)) {
    fail(m.portBusy(options.port));
  }

  // Snapshot who holds each non-loopback address before the Viewer exists, so
  // the post-readiness guard can only attribute a NEWLY bound one to it. An
  // address this machine will not answer for is recorded as unevaluated and
  // carried; only an unreadable interface list leaves the guard blind enough
  // to stop here.
  let bindStateBeforeLaunch = { occupied: new Set(), free: new Set(), unevaluated: new Map() };
  if (isLoopbackHostname(options.hostname)) {
    try {
      bindStateBeforeLaunch = await readNonLoopbackBindState(options.port);
    } catch (error) {
      fail(m.bindCheckFail(error instanceof Error ? error.message : String(error)));
    }
  }

  const runtimeHostEnvironment = cliRuntimeHostEnvironment(process.env, runtimeHostConfig);
  // Both the runtime host and the Viewer launch control clients for this listener.
  runtimeHostEnvironment.LLV_VIEWER_PORT = String(options.port);

  /* Self-update (#2007). A git checkout starts each child from the release
     the Viewer's Update surface last published (or from the package root),
     records what it started, and restarts one child when the surface asks.
     A packaged install records its children too, and the surface reads the
     record's missing checkout as "updates come from the package manager". */
  await takeOverOrphanHost(selfUpdate, runtimeHostConfig);
  relaunch.assertStarting();
  const launcherRevision = headRevision(dirname(cliDir)) ?? releaseNow().sha;
  // Adoption and bind checks yielded: verify custody once more before writing.
  assertLauncherAvailable(selfUpdate, LANG);
  record = createLauncherRecord(selfUpdate.record, {
    checkout: checkout ? packageRoot : null,
    installRoot: packageRoot,
    releasesDir: selfUpdate.releasesDir,
    releasePointer: selfUpdate.releasePointer,
    requestFile: selfUpdate.request,
    port: options.port,
    socket: runtimeHostConfig.socketPath,
  });
  record.set("launcher", { revision: launcherRevision, protocol: LAUNCHER_RELAUNCH_PROTOCOL, defaultBind: options.hostname === DEFAULT_HOSTNAME });

  runtimeHostSupervisor = createRuntimeHostSupervisor(
    runtimeHostConfig,
    viewerServerBunRuntime(),
    runtimeHostEnvironment,
    packageRoot,
    {
      release: releaseNow,
      onStarted: (child, release) => record.started("runtimeHost", child, release),
      onReady: () => record.set("runtimeHost", { state: "healthy", error: null }),
      onStopping: () => record.set("runtimeHost", { state: "stopping" }),
      onExit: (child, spawnedAt) => record.set("runtimeHost", { state: "failed", error: exitError(child, spawnedAt) }),
      onLaunchFailed: (child, spawnedAt, exitedOnItsOwn, detail) => record.set("runtimeHost", {
        state: "failed",
        error: exitedOnItsOwn ? exitError(child, spawnedAt) : { kind: "message", text: detail },
      }),
    },
  );
  const { stopKeepsAgents, restartIntentFile } = await import("./restart-intent.mjs");
  // Register cleanup before starting the runtime host. Fatal startup errors and
  // terminal signals retire the same owned processes and cancel recovery.
  stopStartedProcesses = installSignalHandlers(async fullStop => {
    recoverWeb = null;
    pauseWebRecovery();
    restartRequests?.stop();
    const viewer = serverRef.current;
    if (viewer) viewer.state.stopping = true;
    const drainAgents = fullStop && viewer && (process.platform === "linux" || process.platform === "darwin");
    let result;
    try {
      if (!drainAgents) {
        await stopAll(viewer, tailscaleProcessRef.current, runtimeHostSupervisor);
        return 0;
      }
      if (process.connected && typeof process.send === "function") {
        try { process.send({ kind: "delegatus-launcher-stopping-agents" }, () => {}); }
        catch { /* The forwarding launcher may have already exited. */ }
      }
      const { stopLauncherAgents } = await import("./stop-all.mjs");
      result = await stopLauncherAgents(runtimeHostConfig, { pid: viewer.child.pid, startIdentity: viewer.state.startIdentity }, () => stopChild(viewer));
    } finally {
      if (drainAgents) await stopAll(viewer, tailscaleProcessRef.current, runtimeHostSupervisor);
      if (!relaunch.retainsCustody()) record.remove();
    }
    const text = LANG === "uk"
      ? `Зупинено агентів: ${result.stopped}.${result.unverified ? ` Зупинку не підтверджено для ${result.unverified}.` : ""}`
      : `Stopped ${result.stopped} agent${result.stopped === 1 ? "" : "s"}.${result.unverified ? ` Could not verify shutdown for ${result.unverified}.` : ""}`;
    console.log(`[delegatus] ${text}`);
    // The message names what is left. A failing status would make a service
    // manager that restarts on failure bring Delegatus back after a stop.
    return 0;
  }, () => {
    const { keep, reason } = stopKeepsAgents(restartIntentFile(selfUpdate.record), record.read().launcher);
    if (keep) console.log(`[delegatus] ${LANG === "uk" ? `Перезапуск служби (${reason}): агенти працюють далі.` : `Service restart (${reason}): agents keep running.`}`);
    return keep;
  });
  try {
    await runtimeHostSupervisor.start();
  } catch (error) {
    await runtimeHostSupervisor.stop();
    if (!relaunch.hasTrial()) record.remove();
    fail(m.runtimeHostStartFail(error instanceof Error ? error.message : String(error)));
  }

  const launchWeb = (release, restarting) => {
    relaunch.assertStarting();
    const handle = startServer(
      resolveServer(release.dir, options.hostname),
      options,
      runtime,
      tailscaleProcessRef,
      runtimeHostSupervisor,
      release.dir,
      cliRuntimeHostEnvironment(runtimeHostEnvironment, runtimeHostConfig, release.sha),
      {
        restarting,
        stateDirectory: runtimeHostConfig.stateDirectory,
        extraEnv: { LLV_SELF_UPDATE_RECORD: selfUpdate.record, LLV_VIEWER_STARTUP_PHASES: "1", LLV_LAUNCHER_INSTALL_ID: runtimeHostConfig.installId },
        onStartupOutput: chunk => handle.readiness.observeStartupOutput(chunk),
        onUnexpectedExit: (child) => {
          record.set("web", { state: "failed", error: exitError(child, handle.startedAt) });
          if (recoverWeb) {
            if (Date.now() - handle.startedAt >= RUNTIME_HOST_STABLE_UPTIME_MS) webRestartFailures = 0;
            recoverWeb();
            return true;
          }
          return false;
        },
        onNormalExit: () => stopStartedProcesses(true),
      },
    );
    handle.readiness = createReadinessJournal(selfUpdate.readiness, { revision: release.sha, pid: handle.child.pid });
    handle.startedAt = Date.now();
    serverRef.current = handle;
    serverRef.release = release;
    record.started("web", handle.child, release);
    return handle;
  };
  const waitForReadiness = async (expiry, { child, state, readiness }, release) => {
    const deadline = performance.now() + (expiry - Date.now());
    const lifetime = new AbortController();
    const onChildEnd = () => lifetime.abort();
    child.once("exit", onChildEnd);
    child.once("error", onChildEnd);
    try {
      const ready = await waitForViewerReadiness(options.port, {
        revision: release.sha, silenceMs: VIEWER_READINESS_SILENCE_MS, deadline,
        allowLegacyFallback: !releaseHasRevisionReadiness(release), signal: lifetime.signal,
        probeAccess, onPhase: readiness.observe, startupProgress: readiness.startupProgress,
        onTimeout: ({ reason, phase, lastProgress }) => {
          const message = reason === "ceiling" ? m.serverStartupBudget() : m.serverStartupSilent(VIEWER_READINESS_SILENCE_MS / 1000);
          throw new Error(`${message} ${m.serverStartupProgress(phase, lastProgress)}`);
        },
        assertChildRunning: () => {
          if (state.spawnError) throw new Error(`could not start (${state.spawnError.message})`);
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`exited before it answered (${child.signalCode ? `signal ${child.signalCode}` : `exit code ${child.exitCode}`})`);
          }
        },
      });
      if (!ready) throw new Error(m.serverNotReady());
    } finally {
      child.off("exit", onChildEnd);
      child.off("error", onChildEnd);
    }
  };
  const serverProcess = launchWeb(serverRef.release, relaunch.isReplacementStart());

  /* The --tailscale switch keeps its foreground serve, which stops with the
     Viewer. The remembered choice publishes in the background once the
     server answers, and leaves the mapping to tailscaled at exit. */
  if (options.tailscale && runtime.tailscalePath && !options.tailscaleFromFlag) {
    tailscaleProcessRef.current = serveTailscale(runtime.tailscalePath, options.port);
  }

  const { readiness } = serverProcess;
  try {
    await waitForReadiness(relaunch.startupExpiry() - VIEWER_PAGE_CHECK_TIMEOUT_MS, serverProcess, serverRef.release);
    if (relaunch.isReplacementStart()) {
      const page = await waitForPageAndChunk(options.port, { headers: probeHeaders(), onPhase: readiness.observe });
      if (page) throw new Error(page);
    }
    readiness.finish();
  } catch (error) {
    readiness.finish(error instanceof Error ? error.message : m.serverNotReady());
    await stopAll(serverProcess, tailscaleProcessRef.current, runtimeHostSupervisor);
    fail(error instanceof Error ? error.message : m.serverNotReady());
  }

  // Verify the kernel-visible bind after readiness. This catches a launcher or
  // framework silently widening a requested loopback bind before the listener
  // can remain exposed.
  if (isLoopbackHostname(options.hostname)) {
    let exposedAddress = null;
    try {
      const bindStateAfterLaunch = await readNonLoopbackBindState(options.port);
      // An address the guard could not evaluate narrows what it covered, so say
      // which. Recording it where nobody reads it would make a security check
      // degrade in silence.
      if (bindStateAfterLaunch.unevaluated.size > 0) {
        console.error(m.bindCheckSkipped([...bindStateAfterLaunch.unevaluated.keys()].join(", ")));
      }
      exposedAddress = newlyBoundNonLoopbackAddress(bindStateBeforeLaunch, bindStateAfterLaunch);
    } catch (error) {
      await stopAll(serverProcess, tailscaleProcessRef.current, runtimeHostSupervisor);
      fail(m.bindCheckFail(error instanceof Error ? error.message : String(error)));
    }
    if (exposedAddress !== null) {
      await stopAll(serverProcess, tailscaleProcessRef.current, runtimeHostSupervisor);
      fail(m.unexpectedNonLocalBind(exposedAddress));
    }
  }

  if (
    serverProcess.state.sawAddressInUse ||
    serverProcess.child.exitCode !== null ||
    serverProcess.child.signalCode !== null
  ) {
    if (relaunch.hasTrial()) throw new Error("The replacement Viewer exited as it became ready.");
    // The bind probe can observe a clean exit before the child's exit handler.
    // Both paths must join the same full stop and preserve any drain failure.
    const status = serverProcess.state.sawAddressInUse ? 1 : (serverProcess.child.exitCode ?? 1);
    const shutdownStatus = await stopStartedProcesses(status === 0);
    process.exit(status || shutdownStatus);
  }
  record.set("web", { state: "healthy", error: null });
  // Rotation is a one-shot operator action. Recovery and restart keep the
  // capability established by this first successful Viewer startup.
  options.newOperatorToken = false;
  delete runtimeHostEnvironment.LLV_ROTATE_OPERATOR_SPAWN_CAPABILITY;
  delete process.env.LLV_ROTATE_OPERATOR_SPAWN_CAPABILITY;
  serverProcess.state.restarting = false;
  await relaunch.succeeded();
  // This start settled the handoff it took. A later relaunch inherits the
  // settings and must not ask for custody that the settlement released.
  delete process.env.LLV_LAUNCHER_CREDENTIAL_HANDOFF;
  startupLock.release();
  // The bootstrap retains successful startup after shutdown removes the record.
  // Its private child channel also covers a stop immediately after readiness.
  if (process.connected && typeof process.send === "function") {
    try { process.send({ kind: "delegatus-launcher-healthy" }, () => {}); }
    catch { /* A departed bootstrap cannot receive this optional observation. */ }
  }

  /* Restart requests are taken once startup finishes, for checkouts and
     packaged installs whose launcher supports relaunch. */
  {
    const attemptWeb = async (release, verifyPage = true, keepWhenRefused = false) => {
      const expiry = Date.now() + WEB_RECOVERY_TIMEOUT_MS - (verifyPage ? VIEWER_PAGE_CHECK_TIMEOUT_MS : 0);
      if (!await ensureWebPortFree(selfUpdate, options.port, runtimeHostConfig.socketPath, options.hostname, packageRoot)) {
        return "port-in-use";
      }
      if (!recoverWeb) return "shutdown";
      /* A Viewer that crashed is replaced only once its generation is retired. */
      await boundedWait(serverRef.current?.state.retired, STOP_TIMEOUT_MS, "Viewer retirement timed out");
      await refreshPriority();
      if (!recoverWeb) return "shutdown";
      const handle = launchWeb(release, true);
      const { readiness } = handle;
      try {
        await waitForReadiness(expiry, handle, release);
        if (verifyPage) {
          const page = await waitForPageAndChunk(options.port, { headers: probeHeaders(), onPhase: readiness.observe });
          if (page && keepWhenRefused && /^GET \/ answered 40[13]$/.test(page)) {
            handle.state.restarting = false;
            if (handle.child.exitCode !== null || handle.child.signalCode !== null) throw new Error("exited as it became ready");
            readiness.finish(page);
            return { refused: page };
          }
          if (page) throw new Error(page);
        }
        handle.state.restarting = false;
        if (handle.child.exitCode !== null || handle.child.signalCode !== null) throw new Error("exited as it became ready");
        readiness.finish();
        return null;
      } catch (error) {
        readiness.finish(error instanceof Error ? error.message : "Viewer readiness failed");
        await stopChild(handle);
        return error instanceof Error ? error.message : String(error);
      }
    };
    const scheduleWebRecovery = (release = serverRef.release) => {
      if (webRestartTimer) return;
      webRestartFailures += 1;
      const delay = Math.min(RUNTIME_HOST_RESTART_BASE_MS * 2 ** Math.min(webRestartFailures - 1, 5), RUNTIME_HOST_RESTART_MAX_MS);
      webRestartTimer = setTimeout(() => {
        webRestartTimer = null;
        webRecovery = attemptWeb(release, false).then(failure => {
          if (!recoverWeb) return;
          if (failure === null) {
            record.set("web", { state: "healthy", error: null });
          } else {
            record.set("web", { state: "failed", error: failure === "port-in-use"
              ? { kind: "port-in-use", port: options.port } : { kind: "message", text: failure } });
            scheduleWebRecovery(release);
          }
        }).catch(error => {
          if (!recoverWeb) return;
          record.set("web", { state: "failed", error: { kind: "message", text: error instanceof Error ? error.message : String(error) } });
          scheduleWebRecovery(release);
        }).finally(() => { webRecovery = null; });
      }, delay);
    };
    recoverWeb = () => scheduleWebRecovery();
    const restartWeb = async () => {
      pauseWebRecovery();
      const previous = serverRef.current;
      const previousRelease = serverRef.release;
      record.set("web", { state: "stopping" });
      await stopChild(previous);
      if (!await ensureWebPortFree(selfUpdate, options.port, runtimeHostConfig.socketPath, options.hostname, packageRoot)) {
        record.set("web", { state: "failed", error: { kind: "port-in-use", port: options.port } });
        scheduleWebRecovery(previousRelease);
        return;
      }
      const next = releaseNow();
      const failure = await attemptWeb(next, true, next.dir === previousRelease.dir);
      if (failure === null) {
        webRestartFailures = 0;
        record.set("web", { state: "healthy", error: null });
        return;
      }
      /* The web process is the page the operator restarts from: a release
         that does not come up gives way to the one it replaced. */
      if (failure && typeof failure === "object") {
        record.set("web", { state: "healthy", error: { kind: "message", text: m.webProbeRefused(failure.refused) } });
        return;
      }
      const fallbackFailure = await attemptWeb(previousRelease, false);
      if (fallbackFailure === null) {
        record.set("web", { state: "healthy", error: { kind: "fell-back", revision: next.sha ? next.sha.slice(0, 7) : null, detail: failure } });
        return;
      }
      /* Neither release came up. The web is down and says so; the runtime
         host, the agents it carries and the restart watcher stay up, so the
         next web restart request is still taken. */
      record.set("web", { state: "failed", error: { kind: "message", text: fallbackFailure } });
      console.error(m.webRestartFailed(fallbackFailure));
      scheduleWebRecovery(previousRelease);
    };
    const restartHost = async () => {
      try {
        await refreshPriority();
        if (relaunch.isStopping()) return;
        const fellBack = await runtimeHostSupervisor.restart();
        if (fellBack) {
          record.set("runtimeHost", { state: "healthy", error: { kind: "fell-back", revision: fellBack.sha ? fellBack.sha.slice(0, 7) : null, detail: fellBack.detail } });
        }
      } catch (error) {
        record.set("runtimeHost", { state: "failed", error: { kind: "message", text: error instanceof Error ? error.message : String(error) } });
      }
    };
    restartRequests = watchRestartRequests(selfUpdate.request, async (request, dispatchFence, readmit) => {
      const { requestId, role } = request;
      if (role !== "runtime-host") {
        pauseWebRecovery();
        if (webRecovery) await webRecovery;
        pauseWebRecovery();
      }
      if (role === "relaunch") {
        try { return await relaunch.begin(request, releaseNow(), dispatchFence, readmit); }
        catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (relaunch.hasTrial()) await relaunch.failed(detail);
          record.set("launcher", { state: "healthy", requestId, error: { kind: "message", text: detail } });
        } finally {
          if (!relaunch.isStopping() && recoverWeb && record.read().web.state !== "healthy") recoverWeb();
        }
        return;
      }
      const key = role === "web" ? "web" : "runtimeHost";
      record.set(key, { requestId });
      if (role === "web") await restartWeb();
      else await restartHost();
    }, { isStopping: () => relaunch.isStopping(), admitAuto: async ({ requestId, autoGateId }) => {
      try {
        const url = new URL(`http://127.0.0.1:${options.port}/api/self-update/launcher-admission`);
        url.searchParams.set("requestId", requestId);
        url.searchParams.set("gateId", autoGateId);
        const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "manual", headers: probeHeaders() });
        if (response.status !== 200 || !response.headers.get("content-type")?.includes("application/json")) {
          await response.body?.cancel();
          return false;
        }
        return (await response.json())?.admitted === true;
      } catch { return false; }
    } });
  }

  if (options.tailscaleFromFlag && runtime.tailscalePath) {
    const published = await serveBackground(runtime.tailscalePath, options.port);
    if (published.timedOut || published.code !== 0) {
      const detail = published.timedOut ? "timeout" : published.stderr.trim() || `exit ${published.code}`;
      console.error(OPERATOR_PATTERN.test(published.stderr) ? OPERATOR_HINT : m.phoneServeFailed(detail));
      /* Nothing is published, so the tailnet address answers nothing: the
         banner and its QR would be an invitation to a link that is not
         there. The gate stays on — the key was minted for this start. */
      runtime.tailnetUrl = undefined;
    }
  }

  const browser = !options.noOpen && process.stdout.isTTY
    ? await openBrowser(localUrl(options, runtime))
    : "not-opened";
  printBanner(version, options, runtime, browser, debug);
  if (options.tailscale && process.stdout.isTTY) {
    await printTailscaleBanner(runtime);
  }
  startupOutput.release();
}

/* The service manager keeps starting this checkout file. Keep this handoff
   small: the release pointer selects code, while the checkout remains the
   install identity and the fallback when no published build is valid. The
   marker makes the release's own cli.mjs run its body without another hop. */
function headRevision(dir) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    timeout: 2000, killSignal: "SIGKILL" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function isRealDirectory(dir) {
  try { return lstatSync(dir).isDirectory(); } catch { return false; }
}

function isDirectory(dir) {
  try { return statSync(dir).isDirectory(); } catch { return false; }
}

function stateDirectory() {
  if (process.env.LLV_STATE_DIR?.trim()) return process.env.LLV_STATE_DIR.trim();
  const config = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  const preferred = join(config, "delegatus");
  const legacy = join(config, "agent-log-viewer");
  const app = isRealDirectory(preferred) ? preferred : isDirectory(legacy) ? legacy : preferred;
  return join(app, "state");
}

function releaseLauncher() {
  if (process.env.LLV_LAUNCHER_REEXEC === "1") return null;
  const checkout = findPackageRoot(cliDir);

  const installId = createHash("sha256").update(resolve(checkout)).digest("hex").slice(0, 16);
  const state = stateDirectory();
  const record = join(state, "self-update", `launcher-${installId}.json`);
  const pointer = join(state, "self-update", `release-${installId}.json`);
  let entry;
  try {
    const parsed = JSON.parse(readFileSync(pointer, "utf8"));
    if (typeof parsed.dir !== "string" || !/^[a-f0-9]{40}$/.test(parsed.sha)) return null;
    if (parsed.kind === "package") {
      if (JSON.parse(readFileSync(join(checkout, "package.json"), "utf8")).version !== parsed.baseVersion
        || JSON.parse(readFileSync(join(parsed.dir, "package.json"), "utf8")).version !== parsed.version
        || !existsSync(join(parsed.dir, "dist", "standalone", "server.js")) || !existsSync(join(parsed.dir, "dist", "runtime-host.mjs"))) return null;
    } else {
      const rootHead = headRevision(checkout);
      if ((typeof parsed.checkoutHead === "string" && parsed.checkoutHead !== rootHead)
        || !existsSync(join(parsed.dir, ".next", "BUILD_ID")) || headRevision(parsed.dir) !== parsed.sha) return null;
    }
    entry = join(parsed.dir, "bin", "cli.mjs");
  } catch { return null; }
  if (entry === cliPath || !existsSync(entry)) return null;
  /* A rollback may point at a pre-bootstrap release. Its CLI cannot retain
     the checkout as the install identity, so keep supervising it locally. */
  try {
    if (!readFileSync(entry, "utf8").includes(LAUNCHER_HANDOFF_PROTOCOL)) return null;
  } catch { return null; }
  return { checkout, entry, record };
}

function handOffLauncher({ checkout, entry, record }) {
  return new Promise((done) => {
    const env = { ...process.env, LLV_LAUNCHER_REEXEC: "1", LLV_LAUNCHER_CHECKOUT: checkout };
    const stateDirectory = dirname(dirname(record));
    const child = spawn(process.execPath, [...process.execArgv, entry, ...process.argv.slice(2)], {
      cwd: checkout, env, stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    let forwarded = false;
    let shutdownRequested = false;
    let startupSettled = false;
    let deadlineHandling = false;
    let signalStopTimer;
    let signalKillTimer;
    let drainingAgents = false;
    const armSignalStop = () => {
      clearTimeout(signalStopTimer);
      signalStopTimer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGKILL");
        signalKillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.unref();
          finish(true);
        }, STOP_TIMEOUT_MS);
        signalKillTimer.unref?.();
      }, drainingAgents ? FULL_STOP_TIMEOUT_MS
        : Math.max(STOP_TIMEOUT_MS, childStopGraceMs(stateDirectory, SHUTDOWN_TIMEOUT_MS + STOP_TIMEOUT_MS)));
      signalStopTimer.unref?.();
    };
    const forward = (signal) => {
      if (forwarded) return;
      forwarded = true;
      shutdownRequested = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
        if (startupSettled) armSignalStop();
      }
    };
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    let spawnError = null;
    let timer;
    let healthTimer;
    const settled = () => {
      startupSettled = true;
      clearInterval(healthTimer);
      clearTimeout(timer);
    };
    child.on("message", message => {
      if (message?.kind === "delegatus-launcher-healthy") settled();
      if (message?.kind === "delegatus-launcher-stopping-agents" && !drainingAgents) {
        drainingAgents = true;
        if (signalStopTimer && !signalKillTimer) armSignalStop();
      }
    });
    let finished = false;
    const finish = started => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(healthTimer);
      clearTimeout(signalStopTimer);
      clearTimeout(signalKillTimer);
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      done(started);
    };
    child.once("error", (error) => { spawnError = error; });
    const exitStatus = (code, signal) => code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1);
    const oneShot = ["team", "stop", "export", "import"].includes(process.argv[2]) || process.argv.slice(2).some((arg) => ["-v", "--version", "-h", "--help"].includes(arg));
    child.once("close", (code, signal) => {
      // While the deadline owner performs rollback, bounded cleanup, and the
      // verified fallback decision, it alone settles the handoff.
      if (deadlineHandling) return;
      // A replacement that ends during startup after its switch expired still
      // leaves a pointer and services to account for. Decide that now: a
      // rescheduled timer would hold this launcher with no child to watch.
      if (!startupSettled && !oneShot && active && Date.now() >= deadline) { onDeadline(); return; }
      const status = exitStatus(code, signal);
      let recorded = false;
      if (child.pid) {
        try { recorded = JSON.parse(readFileSync(record, "utf8"))?.launcher?.pid === child.pid; } catch { /* no record */ }
      }
      if (!recorded && !startupSettled && !forwarded && !oneShot) {
        console.error(`[self-update] installed launcher could not start (${spawnError?.message || `exit ${status}`}); using the checkout launcher.`);
        finish(false);
      } else {
        process.exitCode = status;
        finish(true);
      }
    });
    const json = file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
    // Older releases have no readiness message. Retain their healthy record too.
    healthTimer = setInterval(() => {
      if (startupHandoffSucceeded(child.pid, child.exitCode == null && child.signalCode == null, forwarded, json(record))) settled();
    }, 100);
    healthTimer.unref?.();
    const directory = dirname(record);
    const suffix = record.slice(record.lastIndexOf("launcher-") + 9);
    const trialFile = join(directory, `trial-${suffix}`);
    const applyFile = join(directory, "apply.json");
    const trial = json(trialFile), apply = json(applyFile);
    const active = !!(trial && apply && trial.requestId === apply.requestId && trial.target === apply.target
      && trial.target === json(join(directory, `release-${suffix}`))?.sha
      && apply.state === "switching");
    const persistedDeadline = active
      ? Math.min(switchDeadline(apply), Number.isFinite(trial.switchDeadlineAt) ? trial.switchDeadlineAt : Infinity)
      : Infinity;
    const bootstrapDeadline = Date.now() + TERMINAL_BOOTSTRAP_TIMEOUT_MS;
    const deadline = Math.min(bootstrapDeadline,
      Number.isFinite(persistedDeadline) ? persistedDeadline : Infinity);
    const scheduleDeadline = at => {
      timer = setTimeout(onDeadline, Math.max(1, at - Date.now()));
      timer.unref?.();
    };
    const onDeadline = () => { void (async () => {
      clearTimeout(timer);
      timer = undefined;
      const running = child.exitCode == null && child.signalCode == null;
      const observed = json(record);
      // The startup bound ends when this exact child has published a complete
      // healthy generation. Its normal lifetime is then governed by close.
      if (startupHandoffSucceeded(child.pid, running, forwarded, observed)) { settled(); return; }
      const currentTrial = json(trialFile);
      const matchingTrial = currentTrial?.requestId === trial?.requestId && currentTrial?.target === trial?.target;
      const decision = launcherStartupDeadline({ active, switchDeadline: persistedDeadline,
        trial: matchingTrial ? currentTrial : null, requestId: trial?.requestId, target: trial?.target,
        bootstrapDeadline, teardownGraceMs: shutdownTimeoutMs(stateDirectory) });
      if (!decision.expired && running) {
        scheduleDeadline(decision.deadline);
        return;
      }
      deadlineHandling = true;
      clearInterval(healthTimer);
      const terminalTrial = matchingTrial ? currentTrial : trial;
      // A replacement that restored the prior selection and ended inside the
      // rollback window leaves that rollback to the next start.
      const rollbackPending = !decision.expired && decision.phase === "rollback";
      const rollbackExpired = decision.expired && decision.phase === "rollback";
      const switchOverrun = decision.phase === "switch";
      const detail = decision.phase === "refused" ? terminalTrial?.detail ?? "The launcher refused startup"
        : switchOverrun
        ? SWITCH_OVERRUN
        : rollbackExpired ? "The launcher rollback exceeded its 10 minute deadline"
          : "The replacement launcher did not become ready before its startup deadline";
      if (active && !rollbackPending) {
        const refusedTrial = switchOverrun ? { ...terminalTrial, switchOverrun: terminalTrial.switchOverrun ?? SWITCH_OVERRUN } : terminalTrial;
        if (switchOverrun) writeFileSync(trialFile, `${JSON.stringify(refusedTrial)}\n`, { mode: 0o600 });
        const pointer = join(directory, `release-${suffix}`);
        if (json(pointer)?.sha === terminalTrial.target) {
          if (terminalTrial.rollbackPointer === null) {
            try { rmSync(pointer, { force: true }); } catch { /* refusal remains durable */ }
          } else if (typeof terminalTrial.rollbackPointer === "string") {
            const temporary = `${pointer}.${process.pid}.rollback`;
            try { writeFileSync(temporary, terminalTrial.rollbackPointer, { mode: 0o600 }); renameSync(temporary, pointer); }
            catch { try { rmSync(temporary, { force: true }); } catch { /* refusal remains durable */ } }
          }
        }
        try { writeLauncherRefusal({ record, trial: trialFile, request: join(directory, `request-${suffix}`), releasePointer: pointer }, refusedTrial, detail); }
        catch (error) { console.error(`[self-update] terminal handoff refusal could not be persisted: ${error.message}`); }
      }
      const currentRecord = json(record);
      const childOwnsRecord = child.pid && child.exitCode == null && child.signalCode == null
        && currentRecord?.launcher?.pid === child.pid && typeof currentRecord.launcher.startIdentity === "string";
      if (currentRecord && (active || childOwnsRecord)) {
        try {
          const cleanup = import("./launcher-adoption.mjs").then(({ stopRecorded }) => {
            const latest = json(record), latestApply = json(applyFile), latestTrial = json(trialFile);
            const refusalStillOwned = active && latestApply?.requestId === trial.requestId && latestApply.target === trial.target
              && latestApply.state === "failed" && latestTrial?.requestId === trial.requestId && latestTrial.refused === true;
            const childStillOwnsRecord = childOwnsRecord && latest?.launcher?.pid === child.pid
              && latest.launcher.startIdentity === currentRecord.launcher.startIdentity;
            if (!latest || (!refusalStillOwned && !childStillOwnsRecord)) return [];
            return Promise.all([
              stopRecorded(latest.web, latest.socket, latest.port, checkout, join(directory, `release-${suffix}`)),
              stopRecorded(latest.runtimeHost, latest.socket),
            ]);
          });
          await boundedWait(cleanup, SHUTDOWN_TIMEOUT_MS, "The replacement launcher's recorded services did not stop before fallback");
        } catch (error) { console.error(`[self-update] replacement service cleanup exceeded its deadline: ${error.message}`); }
      }
      if (child.pid && child.exitCode == null && child.signalCode == null) {
        const closed = new Promise(resolve => child.once("close", resolve));
        child.kill("SIGKILL");
        try { await boundedWait(closed, STOP_TIMEOUT_MS, "The replacement launcher did not exit after SIGKILL"); }
        catch (error) { console.error(`[self-update] replacement launcher cleanup exceeded its deadline: ${error.message}`); }
      }
      // Only resume the checkout path after proving that the failed candidate
      // is no longer selected. Shutdown owns the handoff when requested.
      let selected = null;
      try { selected = readFileSync(join(directory, `release-${suffix}`), "utf8"); } catch { /* absent pointer */ }
      const restored = !active || rollbackSelectionMatches(selected, terminalTrial.rollbackPointer);
      const resume = active && (switchOverrun || rollbackPending) && restored && !shutdownRequested;
      // A service manager restarts on the replacement's own failure status.
      if (!resume) process.exitCode = exitStatus(child.exitCode, child.signalCode);
      finish(!resume);
    })(); };
    scheduleDeadline(deadline);
  });
}

async function checkoutLauncher() {
  const checkout = findPackageRoot(cliDir);
  const original = join(cliDir, "cli-checkout.mjs");
  /* A hand-managed checkout can move HEAD after the one-time bootstrap step.
     Its saved launcher then belongs to the old commit and must not link against
     the new commit's sibling modules. */
  let savedLauncherIsCurrent = false;
  if (!launcherCheckout && existsSync(original)) {
    const committed = spawnSync("git", ["show", "HEAD:bin/cli.mjs"], {
      cwd: checkout, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 * 1024 * 1024,
      timeout: 2000, killSignal: "SIGKILL",
    });
    try {
      savedLauncherIsCurrent = committed.status === 0 && readFileSync(original).equals(committed.stdout);
    } catch { /* Unreadable backup: use this file's body. */ }
  }
  if (savedLauncherIsCurrent) {
    delete process.env.LLV_LAUNCHER_REEXEC;
    delete process.env.LLV_LAUNCHER_CHECKOUT;
    await import("./cli-checkout.mjs");
    return;
  }
  const tailscale = await import("./tailscale.mjs");
  ({ detectTailscale, getToken, OPERATOR_HINT, OPERATOR_PATTERN, phoneAccessFlagPath,
    readPhoneAccessFlag, readStatus, serveBackground, TailscaleError } = tailscale);
  serveTailscale = tailscale.serve;
  const runtime = await import("./server-runtime.mjs");
  ({ browserOpenCommand, cliRuntimeHostConfig, cliRuntimeHostEnvironment,
    newlyBoundNonLoopbackAddress, readNonLoopbackBindState, viewerChildProcessOptions,
    viewerServerBunRuntime, viewerExitStatus, runtimeHostStartupProgress, waitForRuntimeHostStartup } = runtime);
  runtime.discardUnsupportedApiCredentials();
  ({ createLauncherRecord, exitError, hostEntrypoint, installedRelease, isGitCheckout,
    waitForViewerReadiness, releaseHasRevisionReadiness, accessKeyCanRoundTrip, waitForPageAndChunk, createReadinessJournal, selfUpdatePaths, watchRestartRequests, runtimeHostStartIdentity, readStartIdentity: readLauncherStartIdentity } = await import("./self-update-supervisor.mjs"));
  ({ probeHeadersFrom } = await import("./internalService.mjs"));
  ({ viewerBootGateKey } = await import("./viewerGateKey.mjs").catch(() => ({ viewerBootGateKey: (environment) => environment.LLV_TOKEN || null })));
  ({ findLegacySystemdUnits, legacySystemdNotice } = await import("./legacySystemd.mjs"));
  ({ linkSkills } = await import("./skillLinks.mjs"));
  ({ createRelaunch } = await import("./launcher-relaunch.mjs"));
  ({ assertLauncherAvailable, ensureWebPortFree, takeOverOrphanHost } = await import("./launcher-adoption.mjs"));
  ({ lockLauncherStartup } = await import("./launcher-lock.mjs"));
  ({ retireTelegramConnector } = await import("./telegram-connector-retire.mjs"));
  ({ retireViewerGroup, retireViewerHelpers, viewerGeneration, viewerGenerationSpawnOptions } = await import("./viewer-helpers-retire.mjs"));
  delete process.env.LLV_LAUNCHER_REEXEC;
  delete process.env.LLV_LAUNCHER_CHECKOUT;
  await main();
}

if (process.argv[2] === "service") {
  const { runServiceCommand } = await import("./login-service.mjs");
  process.exitCode = await runServiceCommand(process.argv.slice(3), { root: findPackageRoot(cliDir), lang: LANG });
} else if (process.argv[2] === "memory-profile") {
  if (process.argv.length === 4 && process.argv[3] === "format") {
    process.stdout.write(readFileSync(join(cliDir, "memory-profile-format.json")));
  } else {
    console.error(LANG === "uk" ? "Використання: delegatus memory-profile format" : "Usage: delegatus memory-profile format");
    process.exitCode = 2;
  }
} else if (process.argv[2] === "doctor") {
  // Stay outside launcher custody, release selection and startup side effects.
  try {
    const { runDoctorCommand } = await import("./doctor-command.mjs");
    process.exitCode = await runDoctorCommand(process.argv.slice(3), { lang: LANG });
  } catch {
    console.error(LANG === "uk" ? "Не вдалося завершити діагностику." : "Diagnostics could not complete.");
    process.exitCode = 2;
  }
} else try {
  const custodyModule = join(cliDir, "launcher-credentials.mjs");
  if (existsSync(custodyModule)) {
    const { restoreLauncherCredentials } = await import("./launcher-credentials.mjs");
    const oneShot = ["team", "stop", "export", "import"].includes(process.argv[2]) || process.argv.slice(2).some((arg) => ["-v", "--version", "-h", "--help"].includes(arg));
    restoreLauncherCredentials(launcherCheckout || findPackageRoot(cliDir), process.env, { launch: !oneShot });
  } else if (process.env.LLV_LAUNCHER_CREDENTIAL_HANDOFF === "1") throw new Error("This launcher cannot read protected handoff credentials; keep the current launcher running.");
  const selectedLauncher = releaseLauncher();
  if (!selectedLauncher || !(await handOffLauncher(selectedLauncher))) await checkoutLauncher();
} catch (error) {
  await exitWithFailure(error instanceof Error ? error.message : String(error));
}
