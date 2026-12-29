# openclash-mcp

> **AI 编写声明**：本项目全部代码、部署脚本与说明文档均由 **AI（Antigravity）** 编写、联调与验证。
>
> **项目用途**：提供一个基于 **Streamable HTTP** 协议的远程 **MCP（Model Context Protocol）Server**，让 AI 客户端（如 Antigravity 等支持远程 MCP 的工具）能够通过标准化工具安全读取、校验、备份、修改、回滚并监控 OpenWrt / ImmortalWrt 路由器上的 **OpenClash（Mihomo / Clash.Meta 内核）**，同时兼容标准 Linux `systemd` 云主机与无 `systemd` / `proot` / 无 `/dev/net/tun` 的受限容器沙盒。

---

## 架构与核心特性

```text
AI 客户端 ──(Tailscale WireGuard + Bearer Token)──▶ openclash-mcp (127.0.0.1:8788)
                                                        ├── SSH 管道 (+ 可选 SOCKS5) ──▶ OpenWrt (/etc/openclash/config/ + clash_meta -t)
                                                        └── Mihomo REST API          ──▶ OpenWrt (:9090 策略/测速/连接/热重载)
```

- **双通道分工**：
  - **运行态（9 个工具）**：直连路由器 Mihomo `:9090` External Controller API，秒级查策略组、切节点、测速、看活跃连接、按域名联合追踪命中、刷新 providers。
  - **配置/运维态（11 个工具）**：纯 SSH stdin/stdout 管道操作 `/etc/openclash/config/*.yaml`、行级精准增删单条分流规则（保留原 YAML 注释）、查 UCI 与历史日志，**无需在 OpenWrt Dropbear 安装 `openssh-sftp-server`**。
- **三层防断网保护**：
  1. 本地先行校验 YAML 语法及 Go RE2 正则兼容性（自动拦截 Mihomo 不支持的 `(?=...)` / `(?!...)` 零宽断言）；
  2. 上传临时文件到路由器执行 `clash_meta -t` 内核实测校验，失败拒绝落盘；
  3. 写入前自动备份旧配置到 `/etc/openclash/config/backup/`，再原子替换；服务重启前同样强制跑 `-t` 校验。
- **沙盒与无 TUN 适配**：原生支持 `ROUTER_SOCKS5_PROXY`（如 `socks5://127.0.0.1:1055`），可在无 `systemd`、无 `/dev/net/tun`、无公网额外端口的 `proot`/容器沙盒中配合 `tailscaled --tun=userspace-networking` 稳定运行。
- **默认零公网暴露**：默认绑定 `127.0.0.1:8788`，强制校验 64 位 `Authorization: Bearer <token>`（`crypto.timingSafeEqual`）。

---

## 部署方式 A：标准 Linux 云主机（有 `systemd`）

### 1. 云主机安装并登录 Tailscale
```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

### 2. 初始化并启动服务
```bash
git clone https://github.com/ximing522/openclash-mcp.git /opt/openclash-mcp
cd /opt/openclash-mcp
chmod +x deploy/setup-cloud.sh
sudo ./deploy/setup-cloud.sh
```
1. 将脚本打印的 `keys/router_ed25519.pub` 公钥粘贴到 OpenWrt「系统 → 管理权 → SSH 密钥」；
2. 编辑 `/opt/openclash-mcp/.env`，填入 `ROUTER_SSH_HOST`、`MIHOMO_API_URL` 与 `MIHOMO_API_SECRET`；
3. 启动并开启 Tailscale 私有 HTTPS 反代（需在 Tailscale 控制台开启 MagicDNS + HTTPS Certificates）：
   ```bash
   sudo systemctl restart openclash-mcp
   curl -s http://127.0.0.1:8788/healthz
   sudo tailscale serve --bg http://127.0.0.1:8788
   ```

---

## 部署方式 B：无 `systemd` / `proot` / 无 `/dev/net/tun` 受限沙盒

适用于容器沙盒环境（无 `systemctl`、无内核 TUN 设备、无多余公网端口）：

```bash
git clone https://github.com/ximing522/openclash-mcp.git ~/openclash-mcp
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

# 日常管理
./deploy/status-sandbox.sh
./deploy/stop-sandbox.sh
```

> **用户态 Tailscale 免 `tailscale serve` 接入说明（实战已验证）**：
> - 如果 `tailscaled` 使用了声明式配置参数 `--config=...`，CLI 执行 `tailscale serve` 会报 `serve config denied`。
> - 此时**无需 `tailscale serve`**：在 `userspace-networking` 模式下，同一 Tailnet 内的客户端可直接访问 `http://<云主机TailscaleIP>:8788/mcp`（流量由 Tailscale WireGuard 全程点对点加密、不暴露任何公网端口，同时叠加 64 位 Bearer Token 鉴权）。

---

## OpenWrt / ImmortalWrt 路由器侧配置（含 256MB 低内存设备实战优化）

### 1. 安装 Tailscale 并限制内存（适用于 256MB 内存路由器）
在 256MB 内存且同时运行 OpenClash（Mihomo）的路由器上，默认启动 `tailscaled` 容易触发 OOM。建议按以下方式配置内存硬限制与低干扰模式：

```sh
opkg update && opkg install tailscale
```

修改 `/etc/init.d/tailscale`，在 `procd_open_instance` 中加入 Go 内存限制环境变量并关闭日志上传缓冲：
```sh
procd_set_param env TS_DEBUG_FIREWALL_MODE="$fw_mode" GOGC=10 GOMEMLIMIT=20MiB TS_NO_LOGS_NO_SUPPORT=true
procd_append_param command --no-logs-no-support
```

启用服务并以**不接管 DNS、不改写防火墙规则**的方式加入 Tailnet（避免与 OpenClash 的 DNS 劫持和 nftables/TProxy 规则冲突）：
```sh
/etc/init.d/tailscale enable
/etc/init.d/tailscale restart
tailscale up --accept-dns=false --hostname=openwrt-router --netfilter-mode=off
```

### 2. 防火墙与 Dropbear SSH 放行（确保 WAN 口零暴露）
1. 先确认 `wan` 防火墙区域默认拒绝入站（`input='REJECT'`）且无放行 22/9090 端口的规则：
   ```sh
   uci show firewall.@zone[1]
   uci show firewall | grep -E "dest_port='(22|9090)'"
   ```
2. 将 `tailscale0` 加入 `lan` 区域以允许 Tailnet 内访问路由器的 22 与 9090 端口：
   ```sh
   uci add_list firewall.@zone[0].device='tailscale0'
   uci commit firewall && /etc/init.d/firewall reload
   ```
3. 若 Dropbear 默认仅绑定了 `Interface='lan'`（只监听内网网关 IP，导致 `tailscale0` 无法 SSH），在确认 `wan` 区域 `input='REJECT'` 后取消该接口限制并重载：
   ```sh
   uci delete dropbear.main.Interface
   uci commit dropbear && /etc/init.d/dropbear reload
   ```
4. 将云主机生成的 `keys/router_ed25519.pub` 写入 `/etc/dropbear/authorized_keys`（权限 `600`）。

---

## 接入 MCP 客户端（如 Antigravity）

在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 中新增（二选一）：

```json
"openclash": {
  "url": "https://<your-cloud-host>.<your-tailnet>.ts.net/mcp",
  "headers": {
    "Authorization": "Bearer <填入 .env 中的 MCP_AUTH_TOKEN>"
  }
}
```

或在用户态 Tailscale 下直接通过 Tailnet IP 接入：
```json
"openclash": {
  "url": "http://<云主机TailscaleIP>:8788/mcp",
  "headers": {
    "Authorization": "Bearer <填入 .env 中的 MCP_AUTH_TOKEN>"
  }
}
```

---

## 运维实战注意点（OpenClash 特有机制）

1. **源配置与运行时配置差异**：OpenClash 启动时会把 `/etc/openclash/config/<name>.yaml` 复制到 `/etc/openclash/<name>.yaml` 并注入 LuCI 的面板密码（`secret`）、DNS 覆写和防火墙规则。因此使用 `openclash_config_write` 写入新配置后，推荐调用 `openclash_service_action(action="restart")`（内置 `clash_meta -t` 校验）使运行时与 LuCI 配置保持 100% 一致；路由器 Tailscale 启用 `--netfilter-mode=off` 后，OpenClash 重启期间管理通道不会中断。
2. **`store-selected: true` 策略组缓存**：修改/新增策略组（例如新增 `fallback` 容灾组或调整 `MATCH` 漏网之鱼默认项）并重启后，Mihomo 会优先读取 `cache.db` 中旧的手动选择。重启完成后请调用 `openclash_proxies_list` 核查，并用 `openclash_proxy_select` 将对应 `Selector` 组切到新的默认选项。
3. **低内存路由器规则集建议**：256MB 内存路由器建议优先保留 MetaCubeX 的 `.mrs` 二进制规则集，仅对自维护的小规模规则列表使用 `behavior: classical` + `format: text`。

---

## 内置 20 个 MCP 工具一览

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
| 联合诊断 | `openclash_domain_trace` | 按域名联合查 `/tmp/openclash.log` 历史日志命中 + 实时连接 + 静态规则匹配 |
| 配置态 (SSH) | `openclash_uci_get` | 只读查询 OpenWrt UCI `openclash.config` |
| 配置态 (SSH) | `openclash_config_list` | 列出 `/etc/openclash/config` 与历史备份 |
| 配置态 (SSH) | `openclash_config_get` | 分段读取配置文件 |
| 配置态 (SSH) | `openclash_config_validate` | 本地 YAML+RE2 + 路由器 `clash_meta -t` 干跑校验 |
| 配置态 (SSH) | `openclash_config_write` | 校验 → 自动备份 → 原子写入 → 可选热重载 |
| 配置态 (SSH) | `openclash_rule_add` | 行级精准追加单条分流规则（保留 YAML 注释、支持定位锚点与校验备份） |
| 配置态 (SSH) | `openclash_rule_delete` | 行级精准删除单条分流规则（保护 `MATCH`、保留注释与校验备份） |
| 配置态 (SSH) | `openclash_config_switch` | 校验并切换 UCI `config_path`（可选热重载/重启） |
| 配置态 (SSH) | `openclash_config_rollback` | 从历史备份安全回滚 |
| 运维态 (SSH) | `openclash_logs_get` | 读取 `/tmp/openclash.log` 尾部日志（支持关键字过滤，最多 5000 行） |
| 运维态 (SSH) | `openclash_service_action` | `status` / `reload`（热重载）/ `restart`（先 `-t` 校验再重启） |

---

## 安全提醒

- `.env`、`keys/`、`tailscale-state/` 均已加入 `.gitignore`，**切勿将私钥、Token、机场订阅链接或真实路由器配置提交到公开仓库**。
- OpenWrt 路由器上请务必在 OpenClash「外部控制」设置 `secret`，且**严禁在 WAN 口放行 `9090` 与 `22` 端口**。
