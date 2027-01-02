#!/usr/bin/env bash
# Boots the whole canonical-T3 kone stack for local testing:
#   1. the kone-server fork (T3 server with the additive kone modules)
#   2. the t3-bridge daemon (translates kone's preload calls onto canonical RPCs)
#   3. kone's own web dev server with KONE_BACKEND=t3
#
# Usage:
#   scripts/dev-t3-stack.sh           # boot everything, Ctrl-C stops all three
#   KONE_SERVER_DIR=/path/to/kone-server scripts/dev-t3-stack.sh
#
# First run clones TheTobiGit/kone-server next to this repo and installs
# dependencies in both, which takes a few minutes. Tokens are generated once
# into ~/.kone-t3-dev.env and reused after that — delete that file to reset.
#
# No paid provider key is needed to try agent turns: the dev server registers
# a free "Replay (dev)" provider. To test with real providers, sign in through
# the provider's own CLI on the same machine (canonical auth is server-side).

set -euo pipefail

KONE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER_DIR="${KONE_SERVER_DIR:-$(dirname "$KONE_DIR")/kone-server}"
SERVER_BRANCH="${KONE_SERVER_BRANCH:-kone-server-extensions}"
ENV_FILE="$HOME/.kone-t3-dev.env"
LOG_DIR="${TMPDIR:-/tmp}/kone-t3-stack"
mkdir -p "$LOG_DIR"

red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
dim() { printf '\033[2m%s\033[0m\n' "$*"; }

missing=0
for tool in bun git curl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    red "missing required tool: $tool"
    missing=1
  fi
done
if ! command -v vp >/dev/null 2>&1; then
  red "missing required tool: vp (Vite+) — install from https://viteplus.dev/guide/"
  missing=1
fi
if [ "$missing" -ne 0 ]; then
  exit 1
fi

# ── the server fork ─────────────────────────────────────────────────────────
if [ ! -d "$SERVER_DIR" ]; then
  green "cloning kone-server into $SERVER_DIR"
  git clone --branch "$SERVER_BRANCH" https://github.com/TheTobiGit/kone-server.git "$SERVER_DIR"
else
  dim "kone-server checkout found at $SERVER_DIR"
fi

if [ ! -d "$SERVER_DIR/node_modules" ]; then
  green "installing kone-server dependencies (first run — slow)"
  (cd "$SERVER_DIR" && vp i)
fi

if [ ! -d "$KONE_DIR/node_modules" ]; then
  green "installing kone dependencies (first run — slow)"
  (cd "$KONE_DIR" && bun install)
fi

# ── tokens ──────────────────────────────────────────────────────────────────
if [ ! -f "$ENV_FILE" ]; then
  green "generating dev tokens into $ENV_FILE"
  {
    echo "T3CODE_DEV_AUTH_TOKEN=devtoken-$(openssl rand -hex 24 2>/dev/null || head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    echo "KONE_T3_BRIDGE_TOKEN=$(openssl rand -hex 24 2>/dev/null || head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  } > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi
# shellcheck disable=SC1090
source "$ENV_FILE"
export T3CODE_DEV_AUTH_TOKEN KONE_T3_BRIDGE_TOKEN
export KONE_T3_TOKEN="$T3CODE_DEV_AUTH_TOKEN"

# ── boot ────────────────────────────────────────────────────────────────────
PIDS=()
# vp does not forward SIGTERM to its child processes, so killing only the
# captured PIDs orphans the dev-runner and the next boot hits its state-dir
# lock. Kill the captured PIDs first, then the owners of our three ports —
# but only when their working directory is one of the two repos, so a stray
# process belonging to something else is never touched.
kill_port_owner() {
  local port="$1" pid cwd
  if command -v ss >/dev/null 2>&1; then
    pid="$(ss -H -ltnp 2>/dev/null | grep ":$port " | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1)"
    [ -n "$pid" ] && cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)"
  elif command -v lsof >/dev/null 2>&1; then
    pid="$(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null | head -1)"
    [ -n "$pid" ] && cwd="$(lsof -p "$pid" 2>/dev/null | awk '$4=="cwd" {print $NF}' | head -1)"
  fi
  [ -n "$pid" ] || return 0
  case "$cwd" in
    "$SERVER_DIR"* | "$KONE_DIR"*) kill "$pid" 2>/dev/null || true ;;
  esac
}

cleanup() {
  echo
  dim "stopping the stack"
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  kill_port_owner 13773
  kill_port_owner 4319
  kill_port_owner 3001
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

green "starting the T3 server (log: $LOG_DIR/server.log)"
(
  cd "$SERVER_DIR"
  exec vp run dev:server
) >"$LOG_DIR/server.log" 2>&1 &
PIDS+=($!)

# The server needs a few seconds before it answers; the bridge fails fast
# without it.
for attempt in $(seq 1 60); do
  # there is no /api/health route; any answered HTTP response (even a 404)
  # proves the listener is accepting connections.
  if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:13773/")" != "000" ]; then
    break
  fi
  if ! kill -0 "${PIDS[0]}" 2>/dev/null; then
    red "the server died on boot — last log lines:"
    tail -20 "$LOG_DIR/server.log"
    exit 1
  fi
  sleep 1
done

green "starting the t3-bridge daemon (log: $LOG_DIR/bridge.log)"
(
  cd "$KONE_DIR/packages/t3-bridge"
  exec bun src/daemon.ts
) >"$LOG_DIR/bridge.log" 2>&1 &
PIDS+=($!)

for attempt in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:4319" >/dev/null 2>&1 || curl -s "http://127.0.0.1:4319" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "${PIDS[1]}" 2>/dev/null; then
    red "the bridge died on boot — last log lines:"
    tail -20 "$LOG_DIR/bridge.log"
    exit 1
  fi
  sleep 1
done

green "starting kone's web dev server (log: $LOG_DIR/web.log)"
(
  cd "$KONE_DIR"
  export KONE_BACKEND=t3
  export KONE_T3_BRIDGE_URL="http://127.0.0.1:4319"
  export KONE_T3_BRIDGE_TOKEN
  exec bun run dev:web
) >"$LOG_DIR/web.log" 2>&1 &
PIDS+=($!)

for attempt in $(seq 1 60); do
  if curl -sf "http://localhost:3001" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "${PIDS[2]}" 2>/dev/null; then
    red "the web server died on boot — last log lines:"
    tail -20 "$LOG_DIR/web.log"
    exit 1
  fi
  sleep 1
done

echo
green "kone is running in canonical T3 mode:"
echo
echo "    open  http://localhost:3001"
echo
dim "server log:  $LOG_DIR/server.log"
dim "bridge log:  $LOG_DIR/bridge.log"
dim "web log:     $LOG_DIR/web.log"
echo
dim "Agent turns work out of the box with the free 'Replay (dev)' provider."
dim "For real providers, sign in with the provider's CLI on this machine."
dim "Ctrl-C stops everything."
echo

wait
