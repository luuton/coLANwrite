@echo off
rem Ensure node/npm are available. Return: 0 ok, 1 node missing, 2 npm missing.
rem Explorer double-click does not load shell profiles, so probe common paths.

if exist "%LOCALAPPDATA%\coLANwrite\node\node.exe" set "PATH=%LOCALAPPDATA%\coLANwrite\node;%PATH%"

where node >nul 2>&1
if errorlevel 1 (
  if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\node.exe" set "PATH=%NVM_SYMLINK%;%PATH%"
  if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
  if exist "%ProgramW6432%\nodejs\node.exe" set "PATH=%ProgramW6432%\nodejs;%PATH%"
  if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
  if exist "%LOCALAPPDATA%\Volta\bin\node.exe" set "PATH=%LOCALAPPDATA%\Volta\bin;%PATH%"
)

where node >nul 2>&1
if not errorlevel 1 goto checknpm

if /i "%~1"=="--no-install" exit /b 1

echo.
echo Node.js was not found.
echo A portable Node.js 22 LTS can be installed without administrator rights to:
echo   %LOCALAPPDATA%\coLANwrite\node
echo.
choice /C YN /N /M "Download and install now? [Y/N] "
if errorlevel 2 exit /b 1
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-node.ps1"
if errorlevel 1 exit /b 1
set "PATH=%LOCALAPPDATA%\coLANwrite\node;%PATH%"

:checknpm
where npm >nul 2>&1
if errorlevel 1 exit /b 2
exit /b 0
