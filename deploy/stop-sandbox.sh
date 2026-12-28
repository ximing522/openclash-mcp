#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
PID_FILE="$APP_DIR/run/openclash-mcp.pid"

if [ ! -f "$PID_FILE" ]; then
  echo "未发现 PID 文件（openclash-mcp 可能未运行）。"
  exit 0
fi

PID="$(cat "$PID_FILE" 2>/dev/null || true)"
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  sleep 1
  kill -0 "$PID" 2>/dev/null && kill -9 "$PID" || true
  echo "已停止 openclash-mcp（PID=$PID）。"
else
  echo "进程 PID=${PID:-empty} 已退出。"
fi
rm -f "$PID_FILE"
