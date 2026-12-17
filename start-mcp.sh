#!/usr/bin/env bash
# coLANwrite 本地 MCP（stdio）启动脚本
# 用法：./start-mcp.sh（可在任意工作目录调用；通常由 MCP 客户端配置启动）
#
# 重要：MCP 的 stdout 只能输出 JSON-RPC 消息。
# 本脚本不向 stdout 输出任何内容；所有错误/诊断信息只写 stderr。
# 不自动执行 npm install/build，避免安装输出污染 stdio。
set -euo pipefail

cd "$(dirname "$0")"

log() {
  printf '%s\n' "$*" >&2
}

command -v node >/dev/null 2>&1 || {
  log "错误: 未找到 node，请先安装 Node.js >= 22.6"
  exit 1
}

if ! node -e "var m=process.versions.node.split('.').map(Number);process.exit((m[0]*1000+m[1])<22006?1:0)" >/dev/null 2>&1; then
  log "错误: 需要 Node.js >= 22.6（当前 $(node -v 2>/dev/null || echo unknown)）"
  log "      MCP 服务使用 --experimental-strip-types 直接运行 TypeScript。"
  exit 1
fi

if [ ! -f node_modules/@colanwrite/shared/package.json ]; then
  log "错误: 未找到依赖 node_modules/@colanwrite/shared。"
  log "      请先在仓库根目录执行 npm ci（或 npm install）安装依赖后重试。"
  exit 1
fi

exec node --experimental-strip-types packages/mcp/src/index.ts "$@"
