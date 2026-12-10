// @ts-check
import { serviceCommand } from "./service-manager.mjs";

export const LINGER_FIX = 'sudo loginctl enable-linger "$(id -un)"';

/**
 * Scope the task to the Windows account, the WSL distribution and the Linux
 * user. The description marks the tasks this command owns.
 * @param {'inspect' | 'install' | 'remove'} action
 * @param {string | null} distro
 * @param {number} uid
 */
export function keepaliveScript(action, distro, uid) {
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("Invalid Linux user ID.");
  // PowerShell also recognizes typographic single quotes as delimiters.
  const name = distro
    ? "'" + distro.replace(/['\u2018\u2019\u201a\u201b]/g, quote => quote + quote) + "'"
    : "(Read-Host 'WSL distribution name (see wsl.exe --list --quiet)')";
  const header = [
    "& {",
    "$ErrorActionPreference = 'Stop'",
    `$distro = ${name}`,
    String.raw`if ($distro -notmatch '^[^"\\/<>:|?*\x00-\x1f\x7f]{1,128}$' -or $distro.StartsWith('-')) { throw 'Enter a valid WSL distribution name.' }`,
    "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
    `$taskName = "Delegatus WSL keepalive ($distro, ${uid}, $($identity.User.Value))"`,
    "$marker = 'Managed by Delegatus service install (WSL keepalive v1)'",
    "function Get-DelegatusKeepalive { Get-ScheduledTask | Where-Object { $_.TaskPath -eq '\\' -and $_.TaskName -eq $taskName } }",
    "$task = Get-DelegatusKeepalive",
    "if ($task -and $task.Description -cne $marker) { throw 'A task with this name belongs to another installation.' }",
  ];
  const remove = [
    "if (-not $task) { 'absent'; return }",
    "if ($task.State -in 'Running', 'Queued') { Stop-ScheduledTask -InputObject $task | Out-Null }",
    "Unregister-ScheduledTask -InputObject $task -Confirm:$false | Out-Null",
    "'removed'",
  ];
  if (action === "remove") return [...header, ...remove, "}"].join("\n");

  const definition = [
    "$conhost = Join-Path $env:SystemRoot 'System32\\conhost.exe'",
    "$wsl = Join-Path $env:SystemRoot 'System32\\wsl.exe'",
    `$arguments = '--headless "{0}" -d "{1}" --exec /bin/sleep infinity' -f $wsl, $distro`,
    "if ($task) {",
    "  $trigger = $task.Triggers[0]",
    "  $users = $identity.Name, $identity.User.Value",
    "  if (@($task.Actions).Count -ne 1 -or $task.Actions[0].Execute -ne $conhost -or $task.Actions[0].Arguments -cne $arguments -or",
    "      @($task.Triggers).Count -ne 1 -or $trigger.CimClass.CimClassName -ne 'MSFT_TaskLogonTrigger' -or -not $trigger.Enabled -or",
    "      $trigger.UserId -notin $users -or $task.Principal.UserId -notin $users -or",
    "      $task.Settings.DisallowStartIfOnBatteries -or $task.Settings.StopIfGoingOnBatteries -or $task.Settings.ExecutionTimeLimit -ne 'PT0S') {",
    "    throw 'The Delegatus task was modified. Remove it with delegatus service uninstall before reinstalling.'",
    "  }",
    "}",
  ];
  const inspect = [
    "if (-not $task) { 'absent' } elseif ($task.State -eq 'Running') { 'ready' } else { 'inactive' }",
  ];
  const install = [
    "if (-not $task) {",
    "  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name",
    "  $trigger.ExecutionTimeLimit = 'PT0S'",
    "  $task = Register-ScheduledTask -TaskPath '\\' -TaskName $taskName -Description $marker `",
    "    -Action (New-ScheduledTaskAction -Execute $conhost -Argument $arguments) `",
    "    -Principal (New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited) `",
    "    -Trigger $trigger `",
    "    -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew)",
    "}",
    "if ($task.State -eq 'Disabled') { $task = Enable-ScheduledTask -InputObject $task }",
    "if ($task.State -notin 'Running', 'Queued') { Start-ScheduledTask -InputObject $task | Out-Null }",
    "for ($i = 0; $i -lt 20; $i++) {",
    "  if ((Get-DelegatusKeepalive).State -eq 'Running') { 'ready'; return }",
    "  Start-Sleep -Milliseconds 250",
    "}",
    "'inactive'",
  ];
  return [...header, ...definition, ...(action === "inspect" ? inspect : install), "}"].join("\n");
}

/** @typedef {{ env: NodeJS.ProcessEnv, uid: number, run?: typeof serviceCommand }} WslServiceHost */

/** @param {NodeJS.ProcessEnv} env */
export function wslDistro(env) {
  const distro = env.WSL_DISTRO_NAME?.trim();
  return distro && /^[^"\\/<>:|?*\x00-\x1f\x7f]{1,128}$/.test(distro) && !distro.startsWith("-") ? distro : null;
}

/**
 * Use a shell-free, bounded, noninteractive runner for both Linux and Windows.
 * @param {WslServiceHost} host
 * @param {string} command
 * @param {string[]} args
 * @param {number} timeoutMs
 * @param {AbortSignal} [signal]
 */
async function call(host, command, args, timeoutMs, signal) {
  try {
    const result = await (host.run ?? serviceCommand)(command, args, { env: host.env, signal, timeoutMs });
    return result.code === 0 ? result.stdout.trim() : null;
  } catch {
    if (signal?.aborted) throw signal.reason;
    return null;
  }
}

/** @param {WslServiceHost} host @param {AbortSignal} [signal] */
export async function inspectLinger(host, signal) {
  return call(host, "loginctl", ["--no-ask-password", "show-user", String(host.uid), "--property=Linger", "--value"], 5000, signal);
}

/** @param {WslServiceHost} host */
export async function ensureLinger(host) {
  if (await inspectLinger(host) === "yes") return true;
  await call(host, "loginctl", ["--no-ask-password", "enable-linger", String(host.uid)], 5000);
  return await inspectLinger(host) === "yes";
}

/** @param {'inspect' | 'install' | 'remove'} action @param {WslServiceHost} host @param {AbortSignal} [signal] */
export async function windowsKeepalive(action, host, signal) {
  const distro = wslDistro(host.env);
  if (distro === null) return null;
  const script = keepaliveScript(action, distro, host.uid);
  // Windows PowerShell expects UTF-16LE for -EncodedCommand. Pass the same
  // script we can print for manual use without WSL interop.
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return call(host, "powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], 15000, signal);
}
