#!/usr/bin/env bash
# 只启动后端：API + 协同 + 信令，不提供静态页。
# 等价于 ./start.sh --backend，便于记住和单独调用。
set -euo pipefail
cd "$(dirname "$0")"
exec ./start.sh --backend "$@"
