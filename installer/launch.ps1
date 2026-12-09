# Opens Outings: starts the local app without a console window if it isn't running, then opens
# the board in the default browser. The Start menu shortcut runs this.
param([string]$Page = "")

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$node = Join-Path $root "node\node.exe"
$cli = Join-Path $root "app\src\cli.ts"
$port = 4517

function Test-Listening {
  $null -ne (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

if (-not (Test-Listening)) {
  $conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
  Start-Process -FilePath $conhost -WorkingDirectory (Join-Path $root "app") -ArgumentList @(
    "--headless", "`"$node`"", "--disable-warning=ExperimentalWarning", "`"$cli`"", "serve"
  )
  for ($i = 0; $i -lt 30 -and -not (Test-Listening); $i++) { Start-Sleep -Milliseconds 500 }
}

if (Test-Listening) {
  Start-Process "http://localhost:$port/$Page"
} else {
  Add-Type -AssemblyName PresentationFramework
  $log = Join-Path $env:LOCALAPPDATA "Outings\logs\outings.log"
  [System.Windows.MessageBox]::Show("Outings didn't start. The log is at $log", "Outings") | Out-Null
}
