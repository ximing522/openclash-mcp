# openclash-mcp

> **AI 编写声明**：本项目全部代码、部署脚本与说明文档均由 **AI（Antigravity）** 编写与测试。
>
> **项目用途**：提供一个基于 **Streamable HTTP** 协议的远程 **MCP（Model Context Protocol）Server**，让 AI 客户端（如 Antigravity 等支持远程 MCP 的工具）能够通过标准化工具安全读取、校验、备份、修改、回滚并监控 OpenWrt 路由器上的 **OpenClash（Mihomo / Clash.Meta 内核）**，同时兼容标准 Linux `systemd` 云主机与无 `systemd` / `proot` / 无 `/dev/net/tun` 的受限容器沙盒。

---

## 架构与核心特性

```text
AI 客户端 ──(Tailscale HTTPS + Bearer Token)──▶ openclash-mcp (127.0.0.1:8788)
                                                    ├── SSH 管道 (+ 可选 SOCKS5) ──▶ OpenWrt (/etc/openclash/config/ + clash_meta -t)
                                                    └── Mihomo REST API          ──▶ OpenWrt (:9090 策略/测速/连接/热重载)
```

- **双通道分工**：
  - **运行态（8 个工具）**：直连路由器 Mihomo `:9090` External Controller API，秒级查策略组、切节点、测速、看活跃连接、刷新 providers。
  - **配置/运维态（9 个工具）**：纯 SSH stdin/stdout 管道操作 `/etc/openclash/config/*.yaml`、UCI 与日志，**无需在 OpenWrt Dropbear 安装 `openssh-sftp-server`**。
- **三层防断网保护**：
  1. 本地先行校验 YAML 语法及 Go RE2 正则兼容性（自动拦截 Mihomo 不支持的 `(?=...)` / `(?!...)` 零宽断言）；
  2. 上传临时文件到路由器执行 `clash_meta -t` 内核实测校验，失败拒绝落盘；
  3. 写入前自动备份旧配置到 `/etc/openclash/config/backup/`，再原子替换；服务重启前同样强制跑 `-t` 校验。
- **沙盒与无 TUN 适配**：原生支持 `ROUTER_SOCKS5_PROXY`（如 `socks5://127.0.0.1:1055`），可在无 `systemd`、无 `/dev/net/tun`、无公网额外端口的 `proot`/容器沙盒中配合 `tailscaled --tun=userspace-networking` + `tailscale serve` 稳定运行。
- **默认零公网暴露**：默认绑定 `127.0.0.1:8788`，强制校验 64 位 `Authorization: Bearer <token>`（`crypto.timingSafeEqual`）。

---

## 部署方式 A：标准 Linux 云主机（有 `systemd`）

### 1. 打通云主机与 OpenWrt 路由器的 Tailscale 互通
云主机安装并登录 Tailscale：
```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

OpenWrt 路由器加入同一 Tailnet（`--accept-dns=false` 避免与 OpenClash DNS 冲突）：
```sh
opkg update && opkg install tailscale
/etc/init.d/tailscale enable && /etc/init.d/tailscale start
tailscale up --advertise-routes=192.168.1.0/24 --accept-dns=false
uci add_list firewall.@zone[0].device='tailscale0'
uci commit firewall && /etc/init.d/firewall reload
```
在 Tailscale Admin Console 批准子网路由，并开启 **MagicDNS** 与 **HTTPS Certificates**。

### 2. 初始化并启动服务
```bash
git clone <你的仓库地址> /opt/openclash-mcp
cd /opt/openclash-mcp
chmod +x deploy/setup-cloud.sh
sudo ./deploy/setup-cloud.sh
```
1. 将脚本打印的 `keys/router_ed25519.pub` 公钥粘贴到 OpenWrt「系统 → 管理权 → SSH 密钥」；
2. 编辑 `/opt/openclash-mcp/.env`，填入 `ROUTER_SSH_HOST`、`MIHOMO_API_URL` 与 `MIHOMO_API_SECRET`；
3. 启动并开启 Tailscale 私有 HTTPS 反代：
   ```bash
   sudo systemctl restart openclash-mcp
   curl -s http://127.0.0.1:8788/healthz
   sudo tailscale serve --bg http://127.0.0.1:8788
   ```

---

## 部署方式 B：无 `systemd` / `proot` / 无 `/dev/net/tun` 受限沙盒

适用于容器沙盒环境（无 `systemctl`、无内核 TUN 设备、无多余公网端口）：

```bash
cd ~/openclash-mcp
chmod +x deploy/*.sh

# 1. 启动用户态 Tailscale（监听本地 SOCKS5 127.0.0.1:1055）
./deploy/start-tailscale-userspace.sh
# 按屏幕提示执行 tailscale --socket=... up --accept-dns=false 完成登录

# 2. 一键装包、编译、生成密钥和 .env 并在后台启动 openclash-mcp
./deploy/start-sandbox.sh

# 3. 编辑 .env：填写路由器 Tailscale IP、Mihomo secret，并开启：
#    ROUTER_SOCKS5_PROXY=socks5://127.0.0.1:1055
#    随后重新执行 ./deploy/start-sandbox.sh 使新 .env 生效

# 4. 通过 Tailscale Serve 暴露私有 HTTPS 入口（不占公网端口）
tailscale --socket="$PWD/run/tailscaled.sock" serve --bg http://127.0.0.1:8788

# 日常管理
./deploy/status-sandbox.sh
./deploy/stop-sandbox.sh
```

---

## 接入 MCP 客户端（如 Antigravity）

在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 中新增：

```json
"openclash": {
  "url": "https://<your-cloud-host>.<your-tailnet>.ts.net/mcp",
  "headers": {
    "Authorization": "Bearer <填入 .env 中的 MCP_AUTH_TOKEN>"
  }
}
```

---

## 内置 17 个 MCP 工具一览

| 类别 | 工具名 | 说明 |
| :--- | :--- | :--- |
| 运行态 (API) | `openclash_status` | 内核版本、运行模式、内存、UCI 激活配置、进程状态总览 |
| 运行态 (API) | `openclash_proxies_list` | 列出策略组及当前选中项、延迟（可选含节点） |
| 运行态 (API) | `openclash_proxy_select` | 切换 `Selector` 策略组节点 |
| 运行态 (API) | `openclash_proxy_delay` | 测试单节点或整组延迟 |
| 运行态 (API) | `openclash_rules_list` | 分页/关键字/策略过滤查询当前运行规则 |
| 运行态 (API) | `openclash_providers_manage` | 查看或刷新 `proxy-providers` / `rule-providers` |
| 运行态 (API) | `openclash_connections_summary` | 按域名和策略链聚合活跃连接与总流量 |
| 运行态 (API) | `openclash_connections_close` | 断开单条或全部活跃连接 |
| 配置态 (SSH) | `openclash_uci_get` | 只读查询 OpenWrt UCI `openclash.config` |
| 配置态 (SSH) | `openclash_config_list` | 列出 `/etc/openclash/config` 与历史备份 |
| 配置态 (SSH) | `openclash_config_get` | 分段读取配置文件 |
| 配置态 (SSH) | `openclash_config_validate` | 本地 YAML+RE2 + 路由器 `clash_meta -t` 干跑校验 |
| 配置态 (SSH) | `openclash_config_write` | 校验 → 自动备份 → 原子写入 → 可选热重载 |
| 配置态 (SSH) | `openclash_config_switch` | 校验并切换 UCI `config_path`（可选热重载/重启） |
| 配置态 (SSH) | `openclash_config_rollback` | 从历史备份安全回滚 |
| 运维态 (SSH) | `openclash_logs_get` | 读取 `/tmp/openclash.log` 尾部日志（支持关键字过滤） |
| 运维态 (SSH) | `openclash_service_action` | `status` / `reload`（热重载）/ `restart`（先 `-t` 校验再重启） |

---

## 安全提醒

- `.env`、`keys/`、`tailscale-state/` 均已加入 `.gitignore`，**切勿将私钥、Token、机场订阅链接或真实路由器配置提交到公开仓库**。
- OpenWrt 路由器上请务必在 OpenClash「外部控制」设置 `secret`，且**严禁在 WAN 口放行 `9090` 端口**。
