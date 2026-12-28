#!/usr/bin/env bash
# 适用于无 systemd、无 /dev/net/tun 的 proot/容器沙盒：
# 以后台用户态模式启动 tailscaled，并暴露本地 SOCKS5 (127.0.0.1:1055) 供 openclash-mcp 出站访问路由器，
# 同时支持 `tailscale serve --bg http://127.0.0.1:8788` 实现零公网端口的 Tailnet HTTPS 接入。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
TS_STATE_DIR="${TS_STATE_DIR:-$APP_DIR/tailscale-state}"
TS_SOCK="${TS_SOCK:-$APP_DIR/run/tailscaled.sock}"
TS_PID_FILE="$APP_DIR/run/tailscaled.pid"
TS_LOG_FILE="$APP_DIR/logs/tailscaled.log"
SOCKS_ADDR="${SOCKS_ADDR:-127.0.0.1:1055}"

mkdir -p "$TS_STATE_DIR" "$APP_DIR/run" "$APP_DIR/logs"

if ! command -v tailscaled >/dev/null 2>&1 || ! command -v tailscale >/dev/null 2>&1; then
  echo "错误：未找到 tailscaled / tailscale。请先下载静态二进制包（https://pkgs.tailscale.com/stable/）放入 PATH。" >&2
  exit 1
fi

if [ -f "$TS_PID_FILE" ] && kill -0 "$(cat "$TS_PID_FILE")" 2>/dev/null; then
  echo "tailscaled 已在运行（PID=$(cat "$TS_PID_FILE")）。"
else
  rm -f "$TS_SOCK" "$TS_PID_FILE"
  nohup tailscaled \
    --tun=userspace-networking \
    --statedir="$TS_STATE_DIR" \
    --socket="$TS_SOCK" \
    --socks5-server="$SOCKS_ADDR" \
    --outbound-http-proxy-listener="$SOCKS_ADDR" \
    >>"$TS_LOG_FILE" 2>&1 </dev/null &
  echo $! > "$TS_PID_FILE"
  sleep 2
  echo "tailscaled 用户态模式已启动（PID=$(cat "$TS_PID_FILE")，SOCKS5=${SOCKS_ADDR}）。"
fi

echo ""
echo "下一步命令（使用自定义 socket）："
echo "  1) 登录加入 Tailnet："
echo "     tailscale --socket=\"$TS_SOCK\" up --accept-dns=false"
echo "  2) 在 .env 中设置："
echo "     ROUTER_SOCKS5_PROXY=socks5://${SOCKS_ADDR}"
echo "  3) 开启 Tailnet 私有 HTTPS 反代（无需公网开放端口）："
echo "     tailscale --socket=\"$TS_SOCK\" serve --bg http://127.0.0.1:8788"
echo "     tailscale --socket=\"$TS_SOCK\" serve status"
