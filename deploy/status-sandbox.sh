#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
PID_FILE="$APP_DIR/run/openclash-mcp.pid"
LOG_FILE="$APP_DIR/logs/openclash-mcp.log"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "状态：RUNNING (PID=$(cat "$PID_FILE"))"
else
  echo "状态：STOPPED"
fi

MCP_PORT="$(grep -E '^MCP_PORT=' "$APP_DIR/.env" 2>/dev/null | tail -n1 | cut -d= -f2 | tr -d '[:space:]')"
MCP_PORT="${MCP_PORT:-8788}"
MCP_HOST="$(grep -E '^MCP_HOST=' "$APP_DIR/.env" 2>/dev/null | tail -n1 | cut -d= -f2 | tr -d '[:space:]')"
MCP_HOST="${MCP_HOST:-127.0.0.1}"

echo -n "健康检查： "
curl -fsS "http://${MCP_HOST}:${MCP_PORT}/healthz" || echo "不可达"
echo ""
if [ -f "$LOG_FILE" ]; then
  echo "--- 最近 15 行日志 ---"
  tail -n 15 "$LOG_FILE"
fi
