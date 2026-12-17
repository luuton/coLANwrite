@echo off
rem coLANwrite local MCP (stdio) launcher. Works from any working directory.
rem IMPORTANT: MCP stdout must contain only JSON-RPC messages.
rem This script prints nothing to stdout; diagnostics go to stderr only.
rem It does not run npm install/build automatically to avoid polluting stdio.
setlocal
cd /d "%~dp0"

rem ensure-node probes common install paths; suppress all of its output.
rem Return code: 0 ok, 1 node missing, 2 npm missing (node is still usable here).
rem Do not auto-install Node here (that would write to stdout).
call "%~dp0ensure-node.cmd" --no-install >nul 2>&1
if errorlevel 2 goto check_node
if errorlevel 1 goto missing_node

:check_node
node -e "var m=process.versions.node.split('.').map(Number);process.exit((m[0]*1000+m[1])<22006?1:0)" >nul 2>&1
if errorlevel 1 goto old_node

if not exist "node_modules\@colanwrite\shared\package.json" goto missing_deps

node --experimental-strip-types packages\mcp\src\index.ts %*
exit /b %errorlevel%

:missing_node
>&2 echo [ERROR] Node.js 22.6 or newer not found. Install Node.js 22 LTS and retry.
exit /b 1

:old_node
>&2 echo [ERROR] Node.js 22.6 or newer is required. MCP runs TypeScript via --experimental-strip-types.
exit /b 1

:missing_deps
>&2 echo [ERROR] Missing workspace dependency node_modules\@colanwrite\shared.
>&2 echo [ERROR] Run "npm ci" or "npm install" in the repository root first.
exit /b 1
