#!/usr/bin/env bash
# 重新检查依赖并构建前端。
set -euo pipefail

cd "$(dirname "$0")"

echo "检查项目依赖..."
if ! npm ls --depth=0 >/dev/null 2>&1; then
  echo "安装缺失或更新的依赖..."
  npm ci --prefer-offline --no-audit --no-fund
fi

echo "构建前端..."
npm run build:client

echo
echo "完成。浏览器请硬刷新（Ctrl+Shift+R 或 Cmd+Shift+R）。"
