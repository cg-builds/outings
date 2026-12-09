# Builds the Windows installer into dist\. It only builds: it never runs the installer, never
# installs anything, and does not sign the result.
#
#   dist\Outings-portable.zip   the app, its production packages and a copy of node.exe
#   dist\Outings-Setup.exe      a self-extracting installer made with IExpress (built into Windows)
#                               that runs installer\install.ps1 for the current user only
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-installer.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root "dist"
$stage = Join-Path $dist "stage"
$payload = Join-Path $dist "payload"

foreach ($dir in @($stage, $payload)) {
  if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

# 1. The app: source, web page, example configs. No user data exists in the repo to copy.
$app = Join-Path $stage "app"
New-Item -ItemType Directory -Force -Path $app | Out-Null
foreach ($item in @("src", "public", "config")) {
  Copy-Item -LiteralPath (Join-Path $root $item) -Destination $app -Recurse
}
foreach ($file in @("package.json", "README.md")) {
  Copy-Item -LiteralPath (Join-Path $root $file) -Destination $app
}

# 2. Production packages only, as npm resolved them (no dev tools).
$modules = Join-Path $root "node_modules"
Push-Location $root
try {
  $paths = & npm.cmd ls --omit=dev --all --parseable 2>$null
} finally {
  Pop-Location
}
$count = 0
foreach ($path in $paths) {
  if (-not $path.StartsWith($modules, [StringComparison]::OrdinalIgnoreCase)) { continue }
  $relative = $path.Substring($root.Length + 1)
  $dest = Join-Path $app $relative
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
  Copy-Item -LiteralPath $path -Destination $dest -Recurse -Force
  $count++
}
Write-Host "Copied $count production packages."

# 3. The Node runtime this repo is developed on (MIT licensed; its license goes along).
$nodeExe = (Get-Command node.exe).Source
$nodeDir = Join-Path $stage "node"
New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
Copy-Item -LiteralPath $nodeExe -Destination $nodeDir
$license = Join-Path (Split-Path -Parent $nodeExe) "LICENSE"
if (Test-Path -LiteralPath $license) { Copy-Item -LiteralPath $license -Destination (Join-Path $nodeDir "LICENSE.txt") }

# 4. Launch and uninstall scripts sit next to app\ and node\ once installed.
foreach ($file in @("launch.ps1", "uninstall.ps1")) {
  Copy-Item -LiteralPath (Join-Path $root "installer\$file") -Destination $stage
}

# 5. The portable zip, which is also the installer's payload.
$zip = Join-Path $dist "Outings-portable.zip"
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -CompressionLevel Optimal
Copy-Item -LiteralPath $zip -Destination (Join-Path $payload "Outings.zip")
foreach ($file in @("install.ps1", "install.cmd")) {
  Copy-Item -LiteralPath (Join-Path $root "installer\$file") -Destination $payload
}

# 6. IExpress turns the payload into one self-extracting .exe. It takes a flat file list,
#    which is why the app travels inside Outings.zip.
$exe = Join-Path $dist "Outings-Setup.exe"
$sed = Join-Path $dist "Outings-Setup.sed"
$files = @("Outings.zip", "install.ps1", "install.cmd")
$lines = @(
  "[Version]",
  "Class=IEXPRESS",
  "SEDVersion=3",
  "[Options]",
  "PackagePurpose=InstallApp",
  "ShowInstallProgramWindow=0",
  "HideExtractAnimation=0",
  "UseLongFileName=1",
  "InsideCompressed=0",
  "CAB_FixedSize=0",
  "CAB_ResvCodeSigning=0",
  "RebootMode=N",
  "InstallPrompt=%InstallPrompt%",
  "DisplayLicense=%DisplayLicense%",
  "FinishMessage=%FinishMessage%",
  "TargetName=%TargetName%",
  "FriendlyName=%FriendlyName%",
  "AppLaunched=%AppLaunched%",
  "PostInstallCmd=%PostInstallCmd%",
  "AdminQuietInstCmd=%AdminQuietInstCmd%",
  "UserQuietInstCmd=%UserQuietInstCmd%",
  "SourceFiles=SourceFiles",
  "[Strings]",
  "InstallPrompt=Install Outings for your Windows account? No administrator rights are needed.",
  "DisplayLicense=",
  "FinishMessage=",
  "TargetName=$exe",
  "FriendlyName=Outings setup",
  "AppLaunched=cmd /c install.cmd",
  "PostInstallCmd=<None>",
  "AdminQuietInstCmd=",
  "UserQuietInstCmd="
)
for ($i = 0; $i -lt $files.Count; $i++) { $lines += "FILE$i=`"$($files[$i])`"" }
$lines += "[SourceFiles]"
$lines += "SourceFiles0=$payload\"
$lines += "[SourceFiles0]"
for ($i = 0; $i -lt $files.Count; $i++) { $lines += "%FILE$i%=" }
Set-Content -LiteralPath $sed -Value $lines -Encoding ASCII

if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe -Force }
$iexpress = Join-Path $env:SystemRoot "System32\iexpress.exe"
if ($sed -match "\s") { throw "IExpress can't take a quoted path; build from a folder without spaces." }
# IExpress fails on a quoted SED path, so it is passed bare (checked for spaces above).
$p = Start-Process -FilePath $iexpress -ArgumentList @("/N", "/Q", $sed) -Wait -PassThru -WindowStyle Hidden
if (-not (Test-Path -LiteralPath $exe)) { throw "IExpress did not produce $exe (exit $($p.ExitCode))." }

Remove-Item -LiteralPath $stage -Recurse -Force
Remove-Item -LiteralPath $payload -Recurse -Force
Remove-Item -LiteralPath $sed -Force
foreach ($out in @($zip, $exe)) {
  $mb = [Math]::Round((Get-Item -LiteralPath $out).Length / 1MB, 1)
  $hash = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash
  Write-Host "$out  $mb MB  sha256 $hash"
}
Write-Host "Built, not installed, not signed. Windows SmartScreen will warn about an unsigned file."
