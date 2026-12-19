import { expect, test } from "bun:test";
import { detectWsl, detectWslKind, WSL_INTEROP_FILE } from "./wsl-environment.mjs";
import { ensureLinger, keepaliveScript, windowsKeepalive } from "./wsl-service.mjs";

test("WSL detection recognizes either proc or environment evidence and ignores it on other platforms", () => {
  const proc = new Map<string, string>([["/proc/version", "Linux version 6.8"]]);
  const host = { platform: "linux" as const, env: {}, exists: (file: string) => proc.has(file), read: (file: string) => proc.get(file) ?? "" };
  expect(detectWsl(host)).toBe(false);
  proc.set("/proc/version", "Linux version 6.8.0-azure (Microsoft Linux build)");
  expect(detectWsl(host)).toBe(false);
  expect(detectWsl({ ...host, env: { WSL_DISTRO_NAME: "  " } })).toBe(false);
  expect(detectWsl({ ...host, env: { WSL_DISTRO_NAME: "Ubuntu" } })).toBe(true);
  proc.set(WSL_INTEROP_FILE, "disabled");
  expect(detectWsl(host)).toBe(true);
  for (const platform of ["darwin", "win32"] as const) {
    expect(detectWsl({ ...host, platform, env: { WSL_DISTRO_NAME: "Ubuntu" } })).toBe(false);
  }
  proc.delete(WSL_INTEROP_FILE);
  proc.set("/proc/version", "Linux version 6.6-microsoft-standard-WSL2");
  expect(detectWsl(host)).toBe(true);
  proc.set("/proc/version", "Linux version 4.4.0-19041-Microsoft (build)");
  expect(detectWsl(host)).toBe(true);
  expect(detectWslKind(host)).toBe("wsl1");
  expect(detectWslKind({ ...host, env: { WSL_DISTRO_NAME: "Ubuntu" } })).toBe("wsl1");
  proc.set("/proc/version", "Linux version 4.4.0-1109-azure (Microsoft Linux build)");
  expect(detectWsl(host)).toBe(false);
});

test("linger targets the Linux UID, suppresses authentication prompts and must read back enabled", async () => {
  const calls: string[][] = [];
  let linger = "no";
  let allowed = false;
  const host = {
    uid: 501, env: {},
    run: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (args.includes("enable-linger")) {
        if (allowed) linger = "yes";
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: linger + "\n", stderr: "" };
    },
  };
  const inspect = ["loginctl", "--no-ask-password", "show-user", "501", "--property=Linger", "--value"];
  const enable = ["loginctl", "--no-ask-password", "enable-linger", "501"];
  expect(await ensureLinger(host)).toBe(false);
  expect(calls.splice(0)).toEqual([inspect, enable, inspect]);
  allowed = true;
  expect(await ensureLinger(host)).toBe(true);
  expect(calls.splice(0)).toEqual([inspect, enable, inspect]);
  expect(await ensureLinger(host)).toBe(true);
  expect(calls).toEqual([inspect]);
});

test("Windows Task Scheduler uses a quoted WSL distro, current Windows user, unlimited time and battery-safe settings", async () => {
  const distro = "Developer's Ubuntu [WSL]";
  const calls: string[][] = [];
  const host = {
    uid: 501, env: { WSL_DISTRO_NAME: distro },
    run: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return { code: 0, stdout: "ready\r\n", stderr: "" };
    },
  };
  expect(await windowsKeepalive("install", host)).toBe("ready");
  const [command, ...args] = calls[0];
  expect(command).toBe("powershell.exe");
  expect(args.slice(0, -1)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
  expect(script).toBe(keepaliveScript("install", distro, 501));
  expect(script).toContain("$distro = 'Developer''s Ubuntu [WSL]'");
  expect(script).toContain('$taskName = "Delegatus WSL keepalive ($distro, 501, $($identity.User.Value))"');
  expect(script).toContain("New-ScheduledTaskTrigger -AtLogOn -User $identity.Name");
  expect(script).toContain("New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited");
  expect(script).toContain("System32\\conhost.exe");
  expect(script).toContain("System32\\wsl.exe");
  expect(script).toContain('--headless "{0}" -d "{1}" --exec /bin/sleep infinity');
  expect(script).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew");
  expect(script).toContain("if (-not $task) {");
  expect(script).toContain("if ($task.State -notin 'Running', 'Queued') { Start-ScheduledTask");
  expect(script).not.toContain("-Force");
  expect(keepaliveScript("remove", distro, 501)).toContain("Unregister-ScheduledTask -InputObject $task -Confirm:$false");
  expect(keepaliveScript("remove", distro, 501)).toContain("$found.Description -cne $marker");

  calls.length = 0;
  expect(await windowsKeepalive("install", { ...host, env: { WSL_DISTRO_NAME: "Ubuntu\" --exec other" } })).toBeNull();
  expect(await windowsKeepalive("remove", { ...host, env: {} })).toBeNull();
  expect(calls).toEqual([]);
  expect(keepaliveScript("install", null, 501)).toContain("Read-Host 'WSL distribution name (see wsl.exe --list --quiet)'");
});

test("install and doctor validate the same task definition before accepting Running", () => {
  const install = keepaliveScript("install", "Ubuntu", 501);
  const inspect = keepaliveScript("inspect", "Ubuntu", 501);
  const validation = inspect.slice(inspect.indexOf("function Test-CurrentUser"), inspect.lastIndexOf("Get-KeepaliveStatus $task"));
  expect(install).toContain(validation);
  expect(validation).toContain("$userId -in $identity.User.Value, $identity.Name");
  expect(validation).toContain("([Security.Principal.NTAccount]::new($userId)).Translate([Security.Principal.SecurityIdentifier])");
  expect(validation).toContain("$sid.Value -eq $identity.User.Value");
  expect(validation).toContain("Test-CurrentUser $candidate.Principal.UserId");
  expect(validation).toContain("$action.Execute -eq $conhost -and $action.Arguments -ceq $arguments");
  expect(validation).toContain("$trigger.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $trigger.Enabled");
  expect(validation).toContain("Test-CurrentUser $trigger.UserId");
  expect(validation).toContain("$trigger.ExecutionTimeLimit -eq 'PT0S' -and -not $trigger.Repetition.StopAtDurationEnd");
  expect(validation).toContain("$settings.ExecutionTimeLimit -eq 'PT0S'");
  expect(validation).toContain("-not $settings.DisallowStartIfOnBatteries -and -not $settings.StopIfGoingOnBatteries");
  expect(validation).toContain("if (-not (Test-KeepaliveDefinition $candidate)) { return 'drifted' }\n  if ($candidate.State -eq 'Running') { return 'ready' }");
  expect(install).toContain("if (-not (Test-KeepaliveDefinition $task)) {");
  expect(install).toContain("$trigger.ExecutionTimeLimit = 'PT0S'");
  expect(install).toContain("Set-ScheduledTask @definition");
  expect(install).toContain("$current = Get-KeepaliveStatus (Get-DelegatusKeepalive)");
  expect(inspect).not.toMatch(/(?:Register|Set|Start|Stop|Unregister)-ScheduledTask/);
});
