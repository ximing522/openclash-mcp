#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/openclash-mcp}"
NPM_MIRROR="https://registry.npmmirror.com"

echo "==> [1/6] 检查 Node.js 版本（需要 >= 20）"
if ! command -v node >/dev/null 2>&1; then
  echo "错误：未找到 node，请先安装 Node.js 20+（如 nvm 或 NodeSource）。" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "错误：当前 Node.js 版本为 $(node -v)，请升级至 Node.js 20+。" >&2
  exit 1
fi

cd "$APP_DIR"

echo "==> [2/6] 安装依赖并编译 TypeScript（优先使用 npmmirror 国内源，失败自动回退官方源）"
if ! npm install --registry="$NPM_MIRROR"; then
  echo "警告：npmmirror 安装失败，切换官方源重试..."
  npm install --registry="https://registry.npmjs.org"
fi
npm run build

echo "==> [3/6] 生成云主机免密登录路由器专用的 Ed25519 SSH 密钥"
mkdir -p "$APP_DIR/keys"
chmod 700 "$APP_DIR/keys"
KEY_PATH="$APP_DIR/keys/router_ed25519"
if [ ! -f "$KEY_PATH" ]; then
  ssh-keygen -t ed25519 -N "" -C "openclash-mcp@cloud" -f "$KEY_PATH"
  chmod 600 "$KEY_PATH"
  chmod 644 "${KEY_PATH}.pub"
fi

echo "==> [4/6] 初始化 .env 文件（若不存在）"
if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  TOKEN="$(openssl rand -hex 32)"
  sed -i "s|REPLACE_WITH_64_HEX_SECRET|${TOKEN}|g" "$APP_DIR/.env"
  sed -i "s|./keys/router_ed25519|${KEY_PATH}|g" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  echo "已生成 $APP_DIR/.env（含随机 64 位 MCP_AUTH_TOKEN），请编辑其中的 ROUTER_SSH_HOST / MIHOMO_API_URL / MIHOMO_API_SECRET。"
fi

echo "==> [5/6] 安装并启用 systemd 服务"
cp "$APP_DIR/deploy/openclash-mcp.service" /etc/systemd/system/openclash-mcp.service
sed -i "s|/opt/openclash-mcp|${APP_DIR}|g" /etc/systemd/system/openclash-mcp.service
systemctl daemon-reload
systemctl enable openclash-mcp

echo "==> [6/6] 下一步操作提示"
echo "----------------------------------------------------------------------"
echo "1) 把下面这行 SSH 公钥粘贴到 OpenWrt「系统 -> 管理权 -> SSH 密钥」并保存："
echo ""
cat "${KEY_PATH}.pub"
echo ""
echo "2) 编辑 $APP_DIR/.env，填入路由器的 Tailscale IP（或子网路由 LAN IP 如 192.168.1.1）及 Mihomo secret。"
echo "3) 启动并检查服务："
echo "   systemctl restart openclash-mcp && systemctl status openclash-mcp --no-pager"
echo "   curl -s http://127.0.0.1:8788/healthz"
echo "4) （推荐，与 Loon MCP 一样的 Tailscale HTTPS 接入）在云主机执行："
echo "   tailscale serve --bg http://127.0.0.1:8788"
echo "   tailscale serve status"
echo "----------------------------------------------------------------------"
