@echo off
setlocal
rem Standalone Windows packaging helper for Orbit.
rem Runs from this file's own folder, so the non-ASCII project path is safe.
cd /d "%~dp0"

echo ==================================================
echo  Orbit - Windows installer build (x64 / NSIS)
echo  Source : %CD%
echo  Output : %CD%\dist
echo ==================================================
echo.

call npm run dist:win
set "RC=%ERRORLEVEL%"

echo.
if "%RC%" EQU 0 (
  echo [OK] Build finished. Installer is in the dist folder above.
) else (
  echo [FAIL] Build exited with code %RC%. See the error output above.
)
echo.
echo Press any key to close this window...
pause >nul
exit /b %RC%
