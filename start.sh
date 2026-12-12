#!/usr/bin/env bash
# coLANwrite Linux/macOS 启动脚本
# 用法：
#   ./start.sh                     完整服务
#   ./start.sh p2p                 P2P（仅信令 + 静态页）
#   ./start.sh --no-build          跳过前端构建
#   ./start.sh --admin-token=xxx   固定管理令牌
set -euo pipefail

cd "$(dirname "$0")"

MODE="full"
NO_BUILD=0
BACKEND_ONLY=0
ADMIN_TOKEN_ARG=""

usage() {
  cat <<'USAGE'
用法: ./start.sh [p2p|--backend] [--no-build] [--admin-token=值]

  p2p                 以方案 A 启动（仅信令 + 静态页）
  --backend           只启动后端（API + 协同 + 信令，不含静态页）
  --no-build          跳过前端构建
  --admin-token=值    固定 /admin 管理令牌（8-128 个字符）
  -h, --help          显示帮助

环境变量：PORT、LOG_LEVEL、LOG_FORMAT、COLANWRITE_DATA_DIR 等会透传给服务端。
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    p2p|--p2p) MODE="p2p"; shift ;;
    --backend|--no-static) BACKEND_ONLY=1; NO_BUILD=1; shift ;;
    --no-build) NO_BUILD=1; shift ;;
    --admin-token=*) ADMIN_TOKEN_ARG="${1#*=}"; shift ;;
    --admin-token)
      if [ $# -lt 2 ]; then
        echo "错误: --admin-token 后面需要一个值" >&2
        exit 1
      fi
      ADMIN_TOKEN_ARG="$2"
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 1 ;;
  esac
done

if [ -n "$ADMIN_TOKEN_ARG" ]; then
  if [ "${#ADMIN_TOKEN_ARG}" -lt 8 ]; then
    echo "错误: 管理令牌至少 8 个字符" >&2
    exit 1
  fi
  export ADMIN_TOKEN="$ADMIN_TOKEN_ARG"
fi

command -v node >/dev/null 2>&1 || {
  echo "错误: 未找到 node，请先安装 Node.js >= 22.6" >&2
  exit 1
}

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
NODE_MINOR="$(node -p "process.versions.node.split('.')[1]")"
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 6 ]; }; then
  echo "错误: 需要 Node.js >= 22.6（当前 $(node -v)）" >&2
  echo "      服务端使用 --experimental-strip-types 直接运行 TypeScript。" >&2
  exit 1
fi

if ! npm ls --depth=0 >/dev/null 2>&1; then
  echo "安装依赖..."
  npm ci --prefer-offline --no-audit --no-fund
fi

if [ ! -f packages/server/certs/cert.pem ] || [ ! -f packages/server/certs/key.pem ]; then
  echo "生成 TLS 证书..."
  npm run cert
fi

if [ "$NO_BUILD" -eq 0 ]; then
  echo "构建前端..."
  npm run build:client
fi

if [ "$MODE" = "full" ] && [ -z "${ADMIN_TOKEN:-}" ] && [ -t 0 ]; then
  printf '管理令牌（直接回车自动生成）: '
  IFS= read -r -s ADMIN_TOKEN_INPUT || true
  printf '\n'
  if [ -n "${ADMIN_TOKEN_INPUT:-}" ]; then
    export ADMIN_TOKEN="$ADMIN_TOKEN_INPUT"
  fi
  unset ADMIN_TOKEN_INPUT
fi

export PORT="${PORT:-8443}"

echo
if [ "$BACKEND_ONLY" -eq 1 ]; then
  MODE_LABEL="后端模式（不含静态页）"
elif [ "$MODE" = "p2p" ]; then
  MODE_LABEL="P2P（仅信令）"
else
  MODE_LABEL="完整服务"
fi
echo "启动模式: $MODE_LABEL，端口 $PORT"
echo "按 Ctrl+C 停止。"
echo

if [ "$MODE" = "p2p" ]; then
  exec node --experimental-strip-types scripts/serve-p2p.ts
elif [ "$BACKEND_ONLY" -eq 1 ]; then
  exec node --experimental-strip-types scripts/serve-full.ts --no-static
else
  exec node --experimental-strip-types scripts/serve-full.ts
fi
