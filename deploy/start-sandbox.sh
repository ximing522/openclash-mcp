#!/usr/bin/env bash
# 适用于无 systemd / proot / 容器沙盒的一键初始化与后台启动脚本
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
NPM_MIRROR="${NPM_MIRROR:-https://registry.npmmirror.com}"

cd "$APP_DIR"
mkdir -p "$APP_DIR/run" "$APP_DIR/logs" "$APP_DIR/keys"
chmod 700 "$APP_DIR/keys"

echo "==> [1/5] 检查 Node.js（需要 >= 20）"
if ! command -v node >/dev/null 2>&1; then
  echo "错误：未找到 node，请先安装 Node.js 20+。" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "错误：当前 Node.js 版本为 $(node -v)，请升级至 Node.js 20+。" >&2
  exit 1
fi

echo "==> [2/5] 安装依赖并构建（如尚无 dist/index.js 或 node_modules）"
if [ ! -d "$APP_DIR/node_modules" ]; then
  if ! npm install --registry="$NPM_MIRROR"; then
    echo "警告：npmmirror 安装失败，回退官方源重试..."
    npm install --registry="https://registry.npmjs.org"
  fi
fi
if [ ! -f "$APP_DIR/dist/index.js" ]; then
  npm run build
fi

echo "==> [3/5] 准备免密 SSH 密钥与 .env"
KEY_PATH="$APP_DIR/keys/router_ed25519"
if [ ! -f "$KEY_PATH" ]; then
  ssh-keygen -t ed25519 -N "" -C "openclash-mcp@sandbox" -f "$KEY_PATH"
  chmod 600 "$KEY_PATH"
  chmod 644 "${KEY_PATH}.pub"
fi

if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  TOKEN="$(openssl rand -hex 32)"
  sed -i "s|REPLACE_WITH_64_HEX_SECRET|${TOKEN}|g" "$APP_DIR/.env"
  sed -i "s|./keys/router_ed25519|${KEY_PATH}|g" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  echo "已初始化 $APP_DIR/.env（含随机 64 位 MCP_AUTH_TOKEN）。"
  echo "若需连接路由器，请编辑 .env 里的 ROUTER_SSH_HOST / MIHOMO_API_URL / ROUTER_SOCKS5_PROXY。"
fi

echo "==> [4/5] 后台启动 openclash-mcp（无 systemd 模式）"
PID_FILE="$APP_DIR/run/openclash-mcp.pid"
LOG_FILE="$APP_DIR/logs/openclash-mcp.log"

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "正在停止旧进程 PID=$OLD_PID ..."
    kill "$OLD_PID" 2>/dev/null || true
    sleep 1
  fi
  rm -f "$PID_FILE"
fi

nohup node "$APP_DIR/dist/index.js" >>"$LOG_FILE" 2>&1 </dev/null &
NEW_PID=$!
echo "$NEW_PID" > "$PID_FILE"

echo "==> [5/5] 校验本地 /healthz"
MCP_PORT="$(grep -E '^MCP_PORT=' "$APP_DIR/.env" | tail -n1 | cut -d= -f2 | tr -d '[:space:]')"
MCP_PORT="${MCP_PORT:-8788}"
MCP_HOST="$(grep -E '^MCP_HOST=' "$APP_DIR/.env" | tail -n1 | cut -d= -f2 | tr -d '[:space:]')"
MCP_HOST="${MCP_HOST:-127.0.0.1}"

for _ in $(seq 1 20); do
  if curl -fsS "http://${MCP_HOST}:${MCP_PORT}/healthz" >/dev/null 2>&1; then
    echo "启动成功！PID=${NEW_PID}"
    curl -s "http://${MCP_HOST}:${MCP_PORT}/healthz"
    echo ""
    echo "日志文件：$LOG_FILE"
    echo "路由器免密公钥（粘贴到 OpenWrt SSH 密钥）："
    cat "${KEY_PATH}.pub"
    exit 0
  fi
  sleep 0.5
done

echo "错误：服务未在预期时间内就绪，请检查日志：" >&2
tail -n 30 "$LOG_FILE" >&2 || true
exit 1
