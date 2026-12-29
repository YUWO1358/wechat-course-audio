@echo off
setlocal DisableDelayedExpansion
if /i "%~1"=="-CheckOnly" goto check
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0install.ps1"
set "result=%errorlevel%"
pause
exit /b %result%

:check
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0install.ps1" -CheckOnly
exit /b %errorlevel%
