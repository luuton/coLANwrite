@echo off
cd /d "%~dp0"
echo Stopping coLANwrite...
call npm run stop
echo.
pause
