# Installs Outings for the current Windows user only: no administrator rights, nothing
# system-wide. Program files go to %LOCALAPPDATA%\Programs\Outings; your events, settings and
# photos stay where they always are (%LOCALAPPDATA%\Outings and %APPDATA%\Outings).
param([switch]$NoSchedule, [switch]$NoLaunch)

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$zip = Join-Path $here "Outings.zip"
$target = Join-Path $env:LOCALAPPDATA "Programs\Outings"
$node = Join-Path $target "node\node.exe"
$cli = Join-Path $target "app\src\cli.ts"
$programs = [Environment]::GetFolderPath("Programs")

Write-Host "Installing Outings for $env:USERNAME into $target"

# A running copy holds its files open; stop only our own node.exe.
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.ExecutablePath -eq $node } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# Replace the program files; user data lives elsewhere and is never touched.
foreach ($dir in @("app", "node")) {
  $old = Join-Path $target $dir
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
}
New-Item -ItemType Directory -Force -Path $target | Out-Null
Expand-Archive -LiteralPath $zip -DestinationPath $target -Force

# Start menu shortcuts. The console host runs PowerShell headless, so no window flashes.
$shell = New-Object -ComObject WScript.Shell
$conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
function New-Shortcut([string]$name, [string]$script, [string]$description) {
  $link = $shell.CreateShortcut((Join-Path $programs "$name.lnk"))
  $link.TargetPath = $conhost
  $link.Arguments = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $target $script)`""
  $link.WorkingDirectory = $target
  $link.Description = $description
  $link.Save()
}
New-Shortcut "Outings" "launch.ps1" "Kid friendly events near you"
$un = $shell.CreateShortcut((Join-Path $programs "Uninstall Outings.lnk"))
$un.TargetPath = "powershell.exe"
$un.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $target 'uninstall.ps1')`""
$un.WorkingDirectory = $target
$un.Save()

# Listed under Settings > Apps for this user only (HKCU), so it can be removed from there.
$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Outings"
New-Item -Path $key -Force | Out-Null
$version = (Get-Content -Raw (Join-Path $target "app\package.json") | ConvertFrom-Json).version
Set-ItemProperty -Path $key -Name DisplayName -Value "Outings"
Set-ItemProperty -Path $key -Name DisplayVersion -Value $version
Set-ItemProperty -Path $key -Name Publisher -Value "Outings (unsigned build)"
Set-ItemProperty -Path $key -Name InstallLocation -Value $target
Set-ItemProperty -Path $key -Name UninstallString -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $target 'uninstall.ps1')`""
Set-ItemProperty -Path $key -Name NoModify -Value 1 -Type DWord
Set-ItemProperty -Path $key -Name NoRepair -Value 1 -Type DWord

if (-not $NoSchedule) {
  $answer = Read-Host "Check for new events every day at 1 PM, and when you log on? [Y/n]"
  if ($answer -notmatch "^[nN]") {
    & $node --disable-warning=ExperimentalWarning $cli schedule install
  }
}

Write-Host "Done. Open Outings from the Start menu."
if (-not $NoLaunch) {
  & (Join-Path $target "launch.ps1") -Page "#/setup"
}
