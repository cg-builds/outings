@echo off
rem Runs the per-user Outings installer next to this file. No administrator rights needed.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if errorlevel 1 (
  echo.
  echo The install stopped with an error. Nothing outside your user folders was changed.
  pause
)
