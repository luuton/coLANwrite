#!/usr/bin/env bash
# Connect local repo to a remote (GitHub / Gitee / self-hosted).
# Usage: ./scripts/init-remote.sh https://github.com/USER/REPO.git
set -euo pipefail

cd "$(dirname "$0")/.."

if [ $# -eq 0 ]; then
  echo "Usage: $0 <remote-url>"
  echo "Example: $0 https://github.com/yourname/colanwrite.git"
  exit 1
fi

REMOTE="$1"

echo "[1/4] Checking local repo..."
git rev-parse --git-dir >/dev/null
echo "  OK"

echo "[2/4] Setting remote origin..."
git remote remove origin 2>/dev/null || true
git remote add origin "$REMOTE"
git remote -v

echo "[3/4] Verifying remote..."
if git ls-remote --heads origin >/dev/null 2>&1; then
  echo "  reachable"
else
  echo "  [WARN] Cannot reach remote. Check URL/credentials,"
  echo "         and make sure the repo exists on the hosting site."
fi

echo "[4/4] Pushing..."
git push -u origin master

echo "Done."
