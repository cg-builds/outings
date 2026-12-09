# Removes the Outings program for this user. Your events, settings and photos are kept in
# %LOCALAPPDATA%\Outings and %APPDATA%\Outings; delete those folders yourself to remove them too.

$ErrorActionPreference = "Continue"
$target = $PSScriptRoot
$node = Join-Path $target "node\node.exe"
$cli = Join-Path $target "app\src\cli.ts"
$programs = [Environment]::GetFolderPath("Programs")

$answer = Read-Host "Remove the Outings program? Your saved events and settings are kept. [y/N]"
if ($answer -notmatch "^[yY]") { exit 0 }

if (Test-Path -LiteralPath $node) {
  & $node --disable-warning=ExperimentalWarning $cli schedule remove
}
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.ExecutablePath -eq $node } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

foreach ($name in @("Outings.lnk", "Uninstall Outings.lnk")) {
  $link = Join-Path $programs $name
  if (Test-Path -LiteralPath $link) { Remove-Item -LiteralPath $link -Force }
}
Remove-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Outings" -Recurse -Force -ErrorAction SilentlyContinue

# Only our own folders, by name, so a wrong path can never delete anything else.
foreach ($dir in @("app", "node")) {
  $path = Join-Path $target $dir
  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
}
foreach ($file in @("launch.ps1", "install.ps1", "uninstall.ps1")) {
  $path = Join-Path $target $file
  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
}
if (-not (Get-ChildItem -LiteralPath $target -Force)) { Remove-Item -LiteralPath $target -Force }

Write-Host "Outings is removed. Your data is still in $env:LOCALAPPDATA\Outings and $env:APPDATA\Outings."
Read-Host "Press Enter to close"
