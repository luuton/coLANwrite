@echo off
setlocal

cd /d "%~dp0"

echo ==========================================
echo   coLANwrite launcher
echo ==========================================
echo.

call "%~dp0rebuild.cmd" --no-pause
if errorlevel 1 goto fail

if not exist "packages\server\certs\cert.pem" (
  echo Generating TLS certificate...
  call npm run cert
  if errorlevel 1 goto fail
  echo.
  echo   To remove the browser warning, run once:
  echo   certutil -user -addstore Root "packages\server\certs\cert.pem"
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

:fail
echo.
echo [ERROR] Startup failed. See output above.
pause
exit /b 1
