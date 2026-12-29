@echo off
setlocal DisableDelayedExpansion
if not exist "%~dp0CourseDesk.exe" (
  echo CourseDesk.exe is missing. Extract the complete ZIP to a new folder.
  pause
  exit /b 1
)
"%~dp0CourseDesk.exe" --diagnose
if errorlevel 1 (
  echo Cannot run CourseDesk. See README.md for the Windows x64 and .NET 4.8 requirements.
  pause
  exit /b 1
)
