#!/usr/bin/env bash
# 停止监听指定端口的 coLANwrite 服务。
#   ./stop.sh                默认 8443
#   ./stop.sh --port=8447
#   PORT=8443,8447 ./stop.sh
#   ./stop.sh --force        端口被其他进程占用时也结束
set -euo pipefail

PORTS="${PORT:-8443}"
FORCE=0

usage() {
  cat <<'USAGE'
用法: ./stop.sh [--port=8443[,8447]] [--force]

  --force   即使端口被非 coLANwrite 进程占用也结束
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port=*) PORTS="${1#*=}"; shift ;;
    --port)
      if [ $# -lt 2 ]; then echo "错误: --port 后面需要一个值" >&2; exit 1; fi
      PORTS="$2"; shift 2
      ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 1 ;;
  esac
done

find_pids() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser -n tcp "$port" 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' || true
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null | awk -v p=":$port$" '$4 ~ p {print}' | grep -o 'pid=[0-9]*' | cut -d= -f2 || true
  fi
}

IFS=',' read -r -a PORT_LIST <<< "$PORTS"
TOTAL=0

for port in "${PORT_LIST[@]}"; do
  port="$(echo "$port" | tr -d '[:space:]')"
  [ -n "$port" ] || continue

  PIDS="$(find_pids "$port" | sort -u)"
  if [ -z "$PIDS" ]; then
    echo "端口 $port：无监听服务"
    continue
  fi

  for pid in $PIDS; do
    CMD=""
    if [ -r "/proc/$pid/cmdline" ]; then
      CMD="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    else
      CMD="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    fi

    if [ "$FORCE" -ne 1 ] && ! printf '%s' "$CMD" | grep -Eq 'node.*serve-(full|p2p)|npm.*dev:(full|p2p)'; then
      echo "端口 $port 被其他进程占用: PID $pid $CMD"
      echo "  如确认要结束，请加 --force"
      continue
    fi

    echo "端口 $port：结束 PID $pid${CMD:+ ($CMD)}"
    kill -TERM "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.3
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || echo "结束 PID $pid 失败，可能需要 sudo"
    fi
    TOTAL=$((TOTAL + 1))
  done
done

if [ "$TOTAL" -eq 0 ]; then
  echo "无需清理。"
else
  echo "共清理 $TOTAL 个进程。"
fi
