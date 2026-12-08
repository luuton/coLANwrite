@echo off
rem ============================================
rem   Connect local repo to a remote (GitHub etc.)
rem ============================================
rem Usage:
rem   scripts\init-remote.cmd https://github.com/USER/REPO.git
rem ============================================
setlocal

cd /d "%~dp0.."

if "%~1"=="" (
  echo Usage: scripts\init-remote.cmd ^<remote-url^>
  echo Example: scripts\init-remote.cmd https://github.com/yourname/colanwrite.git
  exit /b 1
)

set REMOTE=%~1

echo.
echo [1/4] Checking local repo...
git rev-parse --git-dir >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Not a git repository.
  exit /b 1
)
echo   OK

echo [2/4] Setting remote origin to %REMOTE%
git remote remove origin >nul 2>&1
git remote add origin "%REMOTE%"
git remote -v

echo.
echo [3/4] Verifying remote is empty / reachable...
git ls-remote --heads origin >nul 2>&1
if errorlevel 1 (
  echo   [WARN] Cannot reach remote. Check the URL and your credentials.
  echo          If the repo does not exist yet, create it on the hosting site first.
) else (
  echo   OK
)

echo.
echo [4/4] Pushing master...
git push -u origin master
if errorlevel 1 (
  echo.
  echo [ERROR] Push failed.
  echo   - Empty repo? Try: git push -u origin master
  echo   - Auth failed? Configure a token or SSH key.
  exit /b 1
)

echo.
echo Done. Remote configured.
endlocal
