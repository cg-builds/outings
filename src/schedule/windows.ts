import { spawnSync } from "node:child_process";

export const TASK_NAME = "Outings sync";
export const TASK_PATH = "\\Outings\\";

/** Single quotes for a PowerShell literal string. */
function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * PowerShell that registers the task: a daily trigger plus an at-logon trigger, both running
 * `catch-up`, which syncs only when the last good run is old enough. "Run as soon as possible
 * after a missed start" is on, so a PC that was off at the daily time catches up when it wakes.
 */
export function installScript(options: {
  nodePath: string;
  cliPath: string;
  workingDir: string;
  time: string;
}): string {
  const args = `--disable-warning=ExperimentalWarning "${options.cliPath}" catch-up --trigger scheduled`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute ${psQuote(options.nodePath)} -Argument ${psQuote(args)} -WorkingDirectory ${psQuote(options.workingDir)}`,
    `$daily = New-ScheduledTaskTrigger -Daily -At ${psQuote(options.time)}`,
    "$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
    "$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)",
    "$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited",
    `Register-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -TaskPath ${psQuote(TASK_PATH)} -Action $action -Trigger $daily,$logon -Settings $settings -Principal $principal -Description 'Fetches kid events for Outings. Created by: outings schedule install' -Force | Out-Null`,
    `Write-Output "installed"`,
  ].join("\n");
}

export function removeScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$t = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -TaskPath ${psQuote(TASK_PATH)} -ErrorAction SilentlyContinue`,
    `if ($t) { Unregister-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -TaskPath ${psQuote(TASK_PATH)} -Confirm:$false; Write-Output "removed" } else { Write-Output "not installed" }`,
  ].join("\n");
}

export function statusScript(): string {
  return [
    `$t = Get-ScheduledTask -TaskName ${psQuote(TASK_NAME)} -TaskPath ${psQuote(TASK_PATH)} -ErrorAction SilentlyContinue`,
    `if (-not $t) { Write-Output "not installed"; exit 0 }`,
    `$i = $t | Get-ScheduledTaskInfo`,
    `$triggers = ($t.Triggers | ForEach-Object { $_.CimClass.CimClassName -replace 'MSFT_Task','' -replace 'Trigger','' }) -join ', '`,
    `Write-Output ("state: " + $t.State)`,
    `Write-Output ("triggers: " + $triggers)`,
    `Write-Output ("start when available: " + $t.Settings.StartWhenAvailable)`,
    `Write-Output ("last run: " + $i.LastRunTime + " (result " + $i.LastTaskResult + ")")`,
    `Write-Output ("next run: " + $i.NextRunTime)`,
    `Write-Output ("runs: " + $t.Actions[0].Execute + " " + $t.Actions[0].Arguments)`,
  ].join("\n");
}

export function runPowerShell(script: string): { ok: boolean; output: string } {
  if (process.platform !== "win32") {
    return { ok: false, output: "The scheduler is Windows only for now." };
  }
  // -EncodedCommand avoids every quoting problem with paths that hold spaces or "&".
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { encoding: "utf8" },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, output: result.error ? result.error.message : output };
}
