@echo off
setlocal

cd /d "%~dp0"

call "%~dp0ensure-node.cmd"
if errorlevel 2 goto nonpm
if errorlevel 1 goto nonode

echo ==========================================
echo   coLANwrite launcher
echo ==========================================
echo.

call "%~dp0rebuild.cmd" --no-pause
if errorlevel 1 goto fail

set "NEEDCERT=0"
if not exist "packages\server\certs\cert.pem" set "NEEDCERT=1"
if not exist "packages\server\certs\key.pem" set "NEEDCERT=1"
if "%NEEDCERT%"=="1" (
  echo Generating TLS certificate...
  call npm run cert
  if errorlevel 1 goto fail
  echo.
  echo   To remove the browser warning, trust the local CA once:
  echo   certutil -user -addstore Root "packages\server\certs\ca.pem"
) else (
  echo Certificate OK
)

if /i not "%~1"=="p2p" (
  if not defined ADMIN_TOKEN (
    echo.
    echo   Admin token for /admin ^(press Enter to auto-generate^):
    set /p "ADMIN_TOKEN=  Token: "
    if defined ADMIN_TOKEN (
      echo   Using custom admin token.
    ) else (
      echo   No token entered; a random token will be printed after startup.
    )
  ) else (
    echo   Using ADMIN_TOKEN from environment.
  )
)

echo Starting server...

echo.
if /i "%~1"=="backend" (
  echo   Mode: B - Backend only ^(API + collab + signaling, no static page^)
  call npm run dev:backend
) else (
  if /i "%~1"=="p2p" (
    echo   Mode: A - P2P ^(signaling only, server can retire^)
    call npm run dev:p2p
  ) else (
    echo   Mode: B - Full server ^(recommended^)
    call npm run dev:full
  )
)
if errorlevel 1 goto fail
exit /b 0

:nonode
echo.
echo [ERROR] Node.js not found.
echo   Install Node.js 22 LTS from https://nodejs.org/ then reopen this window.
goto fail

:nonpm
echo.
echo [ERROR] Node.js found, but npm is missing.
echo   Reinstall Node.js 22 LTS (npm is included), or fix PATH.
goto fail

:fail
echo.
echo [ERROR] Startup failed. See output above.
pause
exit /b 1
