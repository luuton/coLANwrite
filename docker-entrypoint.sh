#!/bin/sh
set -e

MODE="${COLANWRITE_MODE:-full}"

case "$MODE" in
  full)
    exec node --experimental-strip-types scripts/serve-full.ts
    ;;
  backend)
    exec node --experimental-strip-types scripts/serve-full.ts --no-static
    ;;
  p2p)
    exec node --experimental-strip-types scripts/serve-p2p.ts
    ;;
  signal)
    exec node --experimental-strip-types scripts/serve-p2p.ts --signaling-only
    ;;
  *)
    echo "Unknown COLANWRITE_MODE: $MODE (expected full, backend, p2p or signal)" >&2
    exit 1
    ;;
esac
