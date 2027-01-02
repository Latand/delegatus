import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { assertLauncherAvailable, portFree } from "./launcher-adoption.mjs";
import { currentBootEpoch, readStartIdentity } from "./self-update-supervisor.mjs";
import { managerOutcomeUnknown, restartIntentFile, SERVICE_STOP, withdrawRestartIntent, writeRestartIntent } from "./restart-intent.mjs";
import { lockPosixFile } from "./launcher-lock.mjs";
import { cliRuntimeHostConfig } from "./server-runtime.mjs";
import { applyCpuPlacement } from "./install-cpu-placement.mjs";
import { detectWslKind } from "./wsl-environment.mjs";
import { ensureLinger, keepaliveScript, LINGER_FIX, windowsKeepalive, wslDistro } from "./wsl-service.mjs";

export const SERVICE_MARKER = 'Written by "delegatus service install". "delegatus service remove" deletes it.';
import { SERVICE_NAME, AGENT_NAME, launchdDisabled, managerConfigHome, serviceCommand, serviceContainer } from "./service-manager.mjs";
const SETTINGS = ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "LANG", "LC_ALL", "LLV_LANG", "DELEGATUS_TELEMETRY", "LLV_TELEMETRY", "DO_NOT_TRACK"];

export function loginServiceHost() {
  return {
    platform: process.platform, uid: process.getuid?.() ?? -1, home: homedir(), accountHome: userInfo().homedir,
    env: { ...process.env }, bun: process.versions.bun ? process.execPath : "", temp: tmpdir(),
    container: serviceContainer(),
    wsl: detectWslKind,
    run: serviceCommand,
    live(record) { try { assertLauncherAvailable({ record }); return false; } catch { return true; } },
    portFree,
  };
}

function safe(value) {
  if (typeof value !== "string" || /["\x00-\x1f\x7f]/.test(value)) throw new Error("unsafe-value");
  return value;
}
function systemd(value) { return '"' + safe(value).replaceAll("\\", "\\\\").replaceAll("%", "%%").replaceAll("$", () => "$$") + '"'; }
function environmentValue(value) { return '"' + safe(value).replaceAll("\\", "\\\\").replaceAll("%", "%%") + '"'; }
function xml(value) { return safe(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("'", "&apos;"); }
function shellWord(value) { return `'${String(value).replaceAll("'", "'\\''")}'`; }

export function serviceEnvironment(env, home = homedir()) {
  const captured = { PATH: env.PATH || "/usr/bin:/bin" };
  for (const name of SETTINGS) if (env[name] !== undefined) captured[name] = env[name];
  // CLI aliases are normalized before dispatch. Also accept callers using this module directly.
  for (const name of SETTINGS.filter(name => name.startsWith("LLV_"))) {
    const alias = `DELEGATUS_${name.slice(4)}`;
    if (env[alias] !== undefined) captured[name] = env[alias];
  }
  // User managers pass their own environment to jobs. Pin defaults too, and
  // both state names: the CLI folds DELEGATUS_* over LLV_* before starting.
  captured.XDG_CONFIG_HOME = captured.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  captured.XDG_CACHE_HOME = captured.XDG_CACHE_HOME?.trim() || path.join(home, ".cache");
  captured.LLV_STATE_DIR = cliRuntimeHostConfig("/", { env: captured, home }).stateDirectory;
  captured.DELEGATUS_STATE_DIR = captured.LLV_STATE_DIR;
  if (![captured.XDG_CONFIG_HOME, captured.XDG_CACHE_HOME, captured.LLV_STATE_DIR].every(path.isAbsolute)) throw new Error("relative-path");
  for (const value of Object.values(captured)) safe(value);
  return captured;
}

export function renderLoginService({ platform, root, bun, port, env, home }) {
  const args = [bun, path.join(root, "bin", "cli.mjs"), "--no-open", "--port", String(port)];
  if (platform === "linux") return `# ${SERVICE_MARKER}\n[Unit]\nDescription=Delegatus\nStartLimitIntervalSec=600\nStartLimitBurst=5\n\n[Service]\nType=simple\nExecStart=${args.map(systemd).join(" ")}\n${Object.entries(env).map(([key, value]) => `Environment=${environmentValue(`${key}=${value}`)}`).join("\n")}\nRestart=on-failure\nRestartSec=5\nKillMode=process\nTimeoutStopSec=120\nOOMPolicy=continue\nOOMScoreAdjust=100\n\n[Install]\nWantedBy=default.target\n`;
  const log = path.join(home, "Library", "Logs", "Delegatus", "server.log");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${SERVICE_MARKER} -->\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${AGENT_NAME}</string>\n  <key>ProgramArguments</key>\n  <array>${args.map(value => `<string>${xml(value)}</string>`).join("")}</array>\n  <key>EnvironmentVariables</key>\n  <dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("")}</dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>\n  <key>ProcessType</key><string>Interactive</string>\n  <key>ExitTimeOut</key><integer>120</integer>\n  <key>StandardOutPath</key><string>${xml(log)}</string>\n  <key>StandardErrorPath</key><string>${xml(log)}</string>\n</dict>\n</plist>\n`;
}

const COPY = {
  en: {
    usage: "Usage: delegatus service install [--port <n>] | delegatus service restart | delegatus service stop | delegatus service remove",
    unsupported: "Start at login is available on Linux and macOS.", root: "Run as the user who uses Delegatus, without sudo.",
    container: "Use the container's restart policy. See docs/docker.md.", bun: "Run this command with Bun.",
    checkout: "A checkout keeps its own service and deploy procedure. See docs/guide/operations.md and docs/deploy-checkout.md.",
    temporary: "Install the command with bun add -g delegatus-cli, then run delegatus service install.",
    package: "Run the installed command. Run bun add -g delegatus-cli@latest, then try again.",
    old: "Your installed command is older than this release. Run bun add -g delegatus-cli@latest, then run this again.",
    manager: "The per-user service manager is unavailable. Use a desktop login session with a user service manager.",
    foreign: "This service file belongs to another installation; nothing was changed:",
    state: "The service would use a different state directory:", unsafe: "A path or setting contains a quote or control character; use a plain value.",
    absolute: "State, config and cache directories must use absolute paths.",
    changed: "The service file changed during the command. Retry after checking it.", priority: "Could not verify the required service priority. Reconcile retained systemd drop-ins, then rerun `delegatus service install` or use the printed restart command to relocate the running service.", failed: "The service manager refused the command. Check its log and retry.",
    already: "Already installed.", absent: "Not installed. Nothing to remove.", written: "Service file:", command: "Start command:", settings: "Captured settings:",
    running: "Delegatus is already running. The service starts it at your next login. To switch now: delegatus stop --all, then delegatus service install.",
    busy: "Port is busy; the service was not started:", next: "It starts at the next desktop login.",
    later: "Changes apply at the next start (on macOS, next login). Restart at a quiet moment:",
    check: "Check: delegatus doctor", undo: "Undo: delegatus service remove", removed: "Removed:", stopped: "Delegatus stopped. Run delegatus to start it from a terminal.",
    agentsLeft: "Could not verify the running launcher, so its agents may keep running. Stop them with delegatus stop --all.",
    dropin: "Your service drop-ins were left in place:",
    wslManager: "WSL needs systemd and a running user service manager. Enable systemd in /etc/wsl.conf, run wsl.exe --shutdown from Windows, and reopen this distribution.",
    wsl1: "Delegatus services require WSL 2. In Windows PowerShell, check the distribution name with wsl.exe --list --verbose, then run wsl.exe --set-version <distro> 2 with that name. Reopen the distribution and enable systemd.",
    wslRunning: "Delegatus is already running outside the service. To switch now: delegatus stop --all, then rerun the service install command.",
    wslPort: "Free the port or choose another with delegatus service install --port <n>.",
    wslInactive: "Delegatus needs an active, enabled user service. Check journalctl --user -u delegatus.service and rerun the install once the service can start.",
    wslLinger: "WSL linger could not be enabled. Run this in the WSL terminal:",
    wslKeepalive: "WSL can stop Delegatus when the last WSL window closes. Run this in Windows PowerShell under your Windows account to configure and start the keepalive task:",
    wslManual: "In Windows, look for ready in the PowerShell output and confirm that the Delegatus WSL keepalive task for this distribution is Running in Task Scheduler Library. In WSL, confirm that loginctl show-user \"$(id -un)\" -p Linger --value prints yes and systemctl --user is-active delegatus.service prints active. If interop stays disabled, use these manual checks. CLI verification requires powershell.exe to work from WSL and WSL_DISTRO_NAME to be set.",
    wslReady: "The Delegatus user service is running, WSL linger is on and the Windows keepalive task is running. The task starts again at Windows sign-in.",
    wslIncomplete: "WSL service verification is incomplete. Follow the steps above.",
    wslRetryLinger: "After enabling linger, rerun delegatus service install.",
    wslLinuxCleanup: "Linux service cleanup is unfinished. Resolve the service error above and rerun delegatus service uninstall.",
    wslRemove: "Could not remove the WSL keepalive automatically. Run this in Windows PowerShell:",
    wslRemoved: "Removed the Windows keepalive task.",
    wslBusy: "Another Delegatus service command is changing WSL settings. Retry when it finishes.",
  },
  uk: {
    usage: "Використання: delegatus service install [--port <n>] | delegatus service restart | delegatus service stop | delegatus service remove",
    unsupported: "Запуск під час входу доступний у Linux і macOS.", root: "Запустіть від користувача, який працює з Delegatus, без sudo.",
    container: "Скористайтеся політикою перезапуску контейнера. Див. docs/docker.md.", bun: "Запустіть цю команду через Bun.",
    checkout: "Клон репозиторію використовує власну службу й процедуру деплою. Див. docs/guide/operations.md і docs/deploy-checkout.md.",
    temporary: "Встановіть команду через bun add -g delegatus-cli, потім виконайте delegatus service install.",
    package: "Запустіть встановлену команду. Виконайте bun add -g delegatus-cli@latest і повторіть спробу.",
    old: "Встановлена команда старіша за цей реліз. Виконайте bun add -g delegatus-cli@latest і повторіть спробу.",
    manager: "Менеджер служб користувача недоступний. Увійдіть у сеанс із менеджером служб користувача.",
    foreign: "Цей файл служби належить іншій установці; нічого не змінено:",
    state: "Служба використовуватиме інший каталог стану:", unsafe: "Шлях або налаштування містить лапки чи керівний символ; використайте звичайне значення.",
    absolute: "Каталоги стану, налаштувань і кешу мають бути задані абсолютними шляхами.",
    changed: "Файл служби змінився під час виконання команди. Перевірте його й повторіть спробу.", priority: "Не вдалося перевірити потрібний пріоритет служби. Узгодьте збережені drop-in-файли systemd і повторіть `delegatus service install` або виконайте показану команду перезапуску для перенесення запущеної служби.", failed: "Менеджер служб відхилив команду. Перевірте журнал і повторіть спробу.",
    already: "Уже встановлено.", absent: "Не встановлено. Видаляти нічого.", written: "Файл служби:", command: "Команда запуску:", settings: "Збережені налаштування:",
    running: "Delegatus уже працює. Служба запустить його під час наступного входу. Щоб перейти зараз: delegatus stop --all, потім delegatus service install.",
    busy: "Порт зайнятий; службу не запущено:", next: "Запуск відбудеться під час наступного входу в робочий стіл.",
    later: "Зміни діятимуть із наступного запуску (у macOS — входу). Перезапустіть у вільний момент:",
    check: "Перевірка: delegatus doctor", undo: "Скасування: delegatus service remove", removed: "Видалено:", stopped: "Delegatus зупинено. Команда delegatus запустить його з термінала.",
    agentsLeft: "Не вдалося перевірити запущений процес Delegatus, тому його агенти можуть працювати далі. Зупиніть їх командою delegatus stop --all.",
    dropin: "Ваші додаткові налаштування служби збережено:",
    wslManager: "Для WSL потрібні systemd і запущений менеджер служб користувача. Увімкніть systemd у /etc/wsl.conf, виконайте wsl.exe --shutdown у Windows і знову відкрийте цей дистрибутив.",
    wsl1: "Для служби Delegatus потрібен WSL 2. У Windows PowerShell перевірте назву дистрибутива командою wsl.exe --list --verbose і підставте її в команду wsl.exe --set-version <distro> 2. Знову відкрийте дистрибутив і ввімкніть systemd.",
    wslRunning: "Delegatus уже працює поза службою. Щоб перейти на службу, виконайте delegatus stop --all і повторіть команду встановлення служби.",
    wslPort: "Звільніть порт або вкажіть інший командою delegatus service install --port <n>.",
    wslInactive: "Служба користувача Delegatus має бути активною й увімкненою. Перевірте журнал командою journalctl --user -u delegatus.service і повторіть встановлення, коли служба зможе запуститися.",
    wslLinger: "Не вдалося ввімкнути linger у WSL. Виконайте в терміналі WSL:",
    wslKeepalive: "WSL може зупинити Delegatus після закриття останнього вікна WSL. Виконайте це в Windows PowerShell під своїм обліковим записом Windows, щоб налаштувати й запустити задачу підтримки WSL:",
    wslManual: "У Windows перевірте, що PowerShell вивів ready, а задача Delegatus WSL keepalive для цього дистрибутива має стан Running у бібліотеці Планувальника завдань. У WSL перевірте, що loginctl show-user \"$(id -un)\" -p Linger --value виводить yes, а systemctl --user is-active delegatus.service виводить active. Якщо взаємодію з Windows вимкнено, скористайтеся цими перевірками вручну. Для перевірки через CLI потрібні доступна у WSL команда powershell.exe і задана змінна WSL_DISTRO_NAME.",
    wslReady: "Служба користувача Delegatus працює, linger у WSL увімкнено, а задача підтримки WSL у Windows запущена. Задача знову запуститься під час входу в Windows.",
    wslIncomplete: "Перевірку служби у WSL ще не завершено. Виконайте кроки вище.",
    wslRetryLinger: "Коли linger буде ввімкнено, повторіть delegatus service install.",
    wslLinuxCleanup: "Видалення служби в Linux не завершено. Усуньте наведену вище помилку служби й повторіть delegatus service uninstall.",
    wslRemove: "Не вдалося автоматично видалити задачу підтримки WSL. Виконайте це в Windows PowerShell:",
    wslRemoved: "Задачу підтримки WSL у Windows видалено.",
    wslBusy: "Інша команда Delegatus змінює налаштування служби WSL. Повторіть спробу, коли вона завершиться.",
  },
};

function ownedFile(file, copy) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error(`${copy.foreign} ${file}`);
    const bytes = readFileSync(file, "utf8");
    if (!bytes.startsWith(`# ${SERVICE_MARKER}\n`) && !bytes.startsWith(`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${SERVICE_MARKER} -->\n`)) throw new Error(`${copy.foreign} ${file}`);
    return bytes;
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function assertFile(file, expected, copy) {
  if (ownedFile(file, copy) !== expected) throw new Error(copy.changed);
}

function replaceFile(file, previous, bytes, copy) {
  assertFile(file, previous, copy);
  mkdirSync(path.dirname(file), { recursive: true });
  if (previous === null) { writeFileSync(file, bytes, { flag: "wx", mode: 0o600 }); return; }
  const temporary = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    assertFile(file, previous, copy);
    renameSync(temporary, file);
  } finally { try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; } }
}

function properties(text) {
  return Object.fromEntries(text.trim().split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

function stableBun(host) {
  for (const dir of (host.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "bun");
    try { if (realpathSync(candidate) === realpathSync(host.bun)) return candidate; } catch { /* next candidate */ }
  }
  return host.bun;
}

/** @param {string[]} args
 * @param {{root: string, lang?: 'en'|'uk', host?: ReturnType<typeof loginServiceHost>, log?: (line: string) => void}} context
 */
export async function runServiceCommand(args, { root, lang = "en", host = loginServiceHost(), log = console.log }) {
  const copy = COPY[lang];
  const [action, ...options] = args;
  let port = 8898;
  if (action === "install" && options.length === 2 && options[0] === "--port" && /^\d+$/.test(options[1])) port = Number(options[1]);
  else if (!["install", "restart", "stop", "remove", "uninstall"].includes(action) || options.length) { log(copy.usage); return 2; }
  if (!Number.isInteger(port) || port < 1 || port > 65535) { log(lang === "uk" ? `Некоректний порт: ${options[1]}` : `Invalid port: ${options[1]}`); return 1; }
  let wslLock, recoverWindowsRemoval;
  try {
    for (const [refused, message] of [
      [!["linux", "darwin"].includes(host.platform), copy.unsupported], [host.uid === 0, copy.root],
      [host.container, copy.container], [!host.bun, copy.bun], [host.env.LLV_LAUNCHER_REEXEC === "1", copy.old],
      [existsSync(path.join(root, ".git")), copy.checkout],
      [root === host.temp || root.startsWith(host.temp + path.sep) || /(?:^|\/)bunx-\d+-/.test(root), copy.temporary],
      [/(?:^|\/)self-update\/[^/]+\/releases\//.test(root) || !existsSync(path.join(root, "dist", "standalone", "server.js")) || !existsSync(path.join(root, "dist", "runtime-host.mjs")), copy.package],
    ]) if (refused) throw new Error(message);
    const env = serviceEnvironment(host.env, host.home);
    const bun = stableBun(host);
    for (const value of [root, bun, host.home, host.accountHome]) safe(value);
    const manual = cliRuntimeHostConfig(root, { env: { ...host.env, ...env }, home: host.home });
    const managed = cliRuntimeHostConfig(root, { env, home: host.accountHome });
    if (manual.stateDirectory !== managed.stateDirectory) throw new Error(`${copy.state} ${manual.stateDirectory} / ${managed.stateDirectory}`);
    const record = path.join(manual.stateDirectory, "self-update", `launcher-${manual.installId}.json`);
    const linux = host.platform === "linux";
    const wsl = host.wsl(host);
    if (wsl === "wsl1" && action === "install") throw new Error(copy.wsl1);
    const removeKeepalive = async (automatic = true) => {
      if (!wsl) return 0;
      const result = automatic && await windowsKeepalive("remove", host);
      if (result === "absent") return 0;
      if (result === "removed") { log(copy.wslRemoved); return 0; }
      log(copy.wslRemove);
      log(keepaliveScript("remove", wslDistro(host.env), host.uid));
      return 1;
    };
    // Without the manager's config directory we cannot take the shared lock.
    if (wsl && action !== "install" && action !== "restart") recoverWindowsRemoval = () => removeKeepalive(false);
    const domain = `gui/${host.uid}`;
    const job = `${domain}/${AGENT_NAME}`;
    const call = (args) => host.run(linux ? "systemctl" : "launchctl", linux ? ["--user", ...args] : args, {
      env: host.env, timeoutMs: ["stop", "disable", "bootout", "restart"].includes(args[0]) ? 125_000 : 5000,
    });
    const requireCall = async args => { const result = await call(args); if (result.code !== 0) throw new Error(copy.failed); return result; };
    let unit = {}, loaded = false, macPid = 0, macRunning = false, disabled = false, config = path.join(host.accountHome, ".config");
    if (linux) {
      const manager = await call(["show", "--property=Version"]);
      if (manager.code !== 0) throw new Error(wsl === "wsl1" ? copy.wsl1 : wsl ? copy.wslManager : copy.manager);
      const managerEnv = await requireCall(["show-environment"]);
      config = safe(managerConfigHome(managerEnv.stdout, config));
      if (!path.isAbsolute(config)) throw new Error(copy.manager);
      if (wsl) {
        // Hold both managers' changes under the same kernel lock. A retry
        // after process exit can reconcile a partially completed install.
        recoverWindowsRemoval = undefined;
        wslLock = lockPosixFile(path.join(config, "systemd", ".delegatus-wsl-service.lock"), copy.wslBusy);
        if (action !== "install" && action !== "restart") recoverWindowsRemoval = removeKeepalive;
      }
      const shown = await call(["show", SERVICE_NAME, "--property=LoadState,FragmentPath,UnitFileState,ActiveState,NeedDaemonReload,MainPID"]);
      unit = properties(shown.stdout);
      if (!unit.LoadState || shown.code !== 0 && unit.LoadState !== "not-found") throw new Error(copy.manager);
    } else {
      const graphical = (await call(["print", domain])).code === 0;
      if (action === "install") {
        if (!graphical) throw new Error(copy.manager);
        const result = await requireCall(["print-disabled", domain]);
        const observed = launchdDisabled(result.stdout);
        if (observed === null) throw new Error(copy.manager);
        disabled = observed;
      }
      loaded = graphical && (await call(["print", job])).code === 0;
      if (loaded) {
        const listed = await requireCall(["list", AGENT_NAME]);
        macPid = Number(/"PID"\s*=\s*([1-9]\d*)\s*;/.exec(listed.stdout)?.[1] ?? 0);
        macRunning = macPid > 0;
        if (!macRunning && !/"LastExitStatus"\s*=\s*-?\d+\s*;/.test(listed.stdout)) throw new Error(copy.manager);
      }
    }
    const file = linux ? path.join(config, "systemd", "user", SERVICE_NAME) : path.join(host.accountHome, "Library", "LaunchAgents", `${AGENT_NAME}.plist`);
    if (linux && unit.FragmentPath && unit.FragmentPath !== file) throw new Error(`${copy.foreign} ${unit.FragmentPath}`);
    const previous = ownedFile(file, copy);
    if (previous === null && (linux ? unit.LoadState !== "not-found" : loaded)) throw new Error(`${copy.foreign} ${file}`);
    // The launcher the manager runs, proven by its own record. An intent names it.
    const managedLauncher = () => {
      const pid = linux ? Number(unit.MainPID) : macPid;
      if (!previous || !Number.isSafeInteger(pid) || pid <= 1 || !existsSync(record)) throw new Error(copy.manager);
      const { launcher, socket } = JSON.parse(readFileSync(record, "utf8"));
      if (socket !== manual.socketPath || launcher?.pid !== pid || !launcher.bootEpoch || launcher.bootEpoch !== currentBootEpoch()
        || !launcher.startIdentity || launcher.startIdentity !== readStartIdentity(pid)) throw new Error(copy.changed);
      return launcher;
    };
    const declared = async (launcher, reason, args) => {
      const intentFile = restartIntentFile(record);
      const intent = writeRestartIntent(intentFile, launcher, reason, 150_000);
      try {
        await requireCall(args);
      } catch (error) {
        if (!managerOutcomeUnknown(error)) withdrawRestartIntent(intentFile, intent.requestId);
        throw error;
      }
    };
    if (action === "restart") {
      const launcher = managedLauncher();
      assertFile(file, previous, copy);
      await declared(launcher, "configuration", linux ? ["restart", SERVICE_NAME] : ["bootout", job]);
      if (!linux) {
        assertFile(file, previous, copy);
        await requireCall(["bootstrap", domain, file]);
      }
      log(copy.check);
      return 0;
    }
    if (action !== "install") {
      if (previous === null) {
        const status = await removeKeepalive();
        if (status !== 0) return status;
        log(copy.absent); return 0;
      }
      assertFile(file, previous, copy);
      if (linux) await requireCall(action === "stop" ? ["stop", SERVICE_NAME] : ["disable", "--now", SERVICE_NAME]);
      // launchd boots a job out alike for a restart and a stop. Without this
      // declaration the launcher would keep its agents.
      else if (loaded) {
        let launcher;
        if (macRunning) { try { launcher = managedLauncher(); } catch { log(copy.agentsLeft); } }
        await (launcher ? declared(launcher, SERVICE_STOP, ["bootout", job]) : requireCall(["bootout", job]));
      }
      assertFile(file, previous, copy);
      if (action === "stop") { log(copy.stopped); return 0; }
      unlinkSync(file);
      if (linux) {
        await requireCall(["daemon-reload"]);
        try { await call(["reset-failed", SERVICE_NAME]); } catch { /* The owned unit has already been removed. */ }
      } else {
        try { unlinkSync(path.join(host.accountHome, "Library", "Logs", "Delegatus", "server.log")); } catch (error) { if (error.code !== "ENOENT") throw error; }
        try { rmdirSync(path.join(host.accountHome, "Library", "Logs", "Delegatus")); } catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
      }
      log(`${copy.removed} ${file}`);
      if (linux ? unit.ActiveState === "active" : macRunning) log(copy.stopped);
      if (linux && existsSync(`${file}.d`)) log(`${copy.dropin} ${file}.d`);
      return await removeKeepalive();
    }
    const bytes = renderLoginService({ platform: host.platform, root, bun, port, env, home: host.accountHome });
    const changed = bytes !== previous;
    if (changed) replaceFile(file, previous, bytes, copy);
    const guarded = async args => { assertFile(file, bytes, copy); const result = await requireCall(args); assertFile(file, bytes, copy); return result; };
    if (linux) {
      try {
        await applyCpuPlacement({ dir: path.dirname(file), unit: SERVICE_NAME,
          forceReload: changed || unit.NeedDaemonReload === "yes",
          run: async args => { const result = await guarded(args); return result.stdout; } });
      } catch (error) {
        throw new Error(`${copy.priority} ${error instanceof Error ? error.message : ""}`.trim());
      }
      if (unit.UnitFileState !== "enabled") await guarded(["enable", SERVICE_NAME]);
      if (unit.ActiveState === "failed") await guarded(["reset-failed", SERVICE_NAME]);
    } else {
      if (changed) mkdirSync(path.join(host.accountHome, "Library", "Logs", "Delegatus"), { recursive: true });
      if (disabled) await guarded(["enable", job]);
    }
    const active = linux ? ["active", "activating", "deactivating"].includes(unit.ActiveState) : macRunning;
    if (changed && (active || loaded)) log(`${copy.later} delegatus service restart`);
    if (!active || (linux && unit.ActiveState === "failed")) {
      // Recheck the launcher if the port probe awaited.
      const liveBeforeProbe = host.live(record);
      const free = !liveBeforeProbe && await host.portFree(port);
      if (free) assertFile(file, bytes, copy);
      if (liveBeforeProbe || (free && host.live(record))) {
        log(wsl ? copy.wslRunning : copy.running);
        if (wsl) return 1;
      } else if (!free) {
        log(`${copy.busy} ${port}`);
        if (wsl) { log(copy.wslPort); return 1; }
      } else {
        await guarded(linux ? ["start", SERVICE_NAME] : loaded ? ["kickstart", job] : ["bootstrap", domain, file]);
      }
    }
    if (wsl) {
      const linger = await ensureLinger(host);
      if (!linger) { log(copy.wslLinger); log(LINGER_FIX); }
      assertFile(file, bytes, copy);
      const keepalive = await windowsKeepalive("install", host) === "ready";
      if (!keepalive) {
        log(copy.wslKeepalive);
        log(keepaliveScript("install", wslDistro(host.env), host.uid));
        log(copy.wslManual);
      } else if (!linger) {
        log(copy.wslRetryLinger);
      }
      const observed = await guarded(["show", SERVICE_NAME, "--property=FragmentPath,UnitFileState,ActiveState"]);
      const installed = properties(observed.stdout);
      if (installed.FragmentPath !== file || installed.UnitFileState !== "enabled" || installed.ActiveState !== "active") {
        log(copy.wslInactive);
        return 1;
      }
      if (!linger || !keepalive) { log(copy.wslIncomplete); return 1; }
      log(copy.wslReady);
    }
    if (!changed) log(copy.already);
    log(`${copy.written} ${file}`);
    log(`${copy.command} ${[bun, path.join(root, "bin", "cli.mjs"), "--no-open", "--port", port].map(shellWord).join(" ")}`);
    log(`${copy.settings} ${Object.keys(env).join(", ")}`);
    log(linux ? "journalctl --user -u delegatus.service" : path.join(host.accountHome, "Library", "Logs", "Delegatus", "server.log"));
    log(copy.check); log(copy.undo);
    return 0;
  } catch (error) {
    log(error.message === "unsafe-value" ? copy.unsafe : error.message === "relative-path" ? copy.absolute : error.code === "ENOENT" || error.killed ? copy.manager : error.message || copy.failed);
    if (recoverWindowsRemoval) {
      log(copy.wslLinuxCleanup);
      await recoverWindowsRemoval();
    }
    return 1;
  } finally {
    wslLock?.release();
  }
}
