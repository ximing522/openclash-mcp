import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppConfig } from "./config.js";
import { MihomoClient } from "./mihomo.js";
import { assertSafeConfigName, RouterSshClient } from "./router-ssh.js";

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }],
  };
}

export function createOpenClashMcpServer(cfg: AppConfig): McpServer {
  const mihomo = new MihomoClient(cfg);
  const ssh = new RouterSshClient(cfg);

  const server = new McpServer({
    name: "openclash-mcp",
    version: "1.0.0",
  });

  // 1. 状态总览
  server.tool(
    "openclash_status",
    "Read OpenClash / Mihomo runtime status: kernel version, mode, memory, active UCI config_path, and router process state.",
    {},
    async () => {
      try {
        const [version, runtimeCfg, connections, uci, svc] = await Promise.all([
          mihomo.getVersion().catch((e) => ({ error: String(e) })),
          mihomo.getConfigs().catch((e) => ({ error: String(e) })),
          mihomo.getConnections().catch((e) => ({ error: String(e) })),
          ssh.getUciOpenclash().catch((e) => ({ error: String(e) })),
          ssh.getServiceStatus().catch((e) => ({ running: false, raw: String(e) })),
        ]);
        const connObj = connections as Record<string, unknown>;
        return jsonResult({
          version,
          runtimeConfig: runtimeCfg,
          traffic:
            "downloadTotal" in connObj
              ? {
                  downloadTotal: connObj.downloadTotal,
                  uploadTotal: connObj.uploadTotal,
                  memoryBytes: connObj.memory ?? null,
                  activeConnections: Array.isArray(connObj.connections)
                    ? connObj.connections.length
                    : 0,
                }
              : connections,
          uciActiveConfig: (uci as Record<string, string>).config_path ?? null,
          uciEnMode: (uci as Record<string, string>).en_mode ?? null,
          service: svc,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 2. 列出策略组与选中项
  server.tool(
    "openclash_proxies_list",
    "List Mihomo proxy groups (or a specific group) with type, currently selected node, members, and latest delay.",
    {
      group: z.string().optional().describe("Optional exact proxy group name to inspect in detail."),
      includeNodes: z
        .boolean()
        .default(false)
        .describe("Include individual proxy nodes in addition to groups when group is omitted."),
    },
    async ({ group, includeNodes }) => {
      try {
        const { proxies } = await mihomo.getProxies();
        if (group) {
          const item = proxies[group];
          if (!item) {
            return errorResult(new Error(`Proxy group "${group}" not found.`));
          }
          return jsonResult(item);
        }

        const groupTypes = new Set(["Selector", "URLTest", "Fallback", "LoadBalance", "Relay"]);
        const groups: Array<Record<string, unknown>> = [];
        const nodes: Array<Record<string, unknown>> = [];

        for (const [name, p] of Object.entries(proxies)) {
          const type = String(p.type ?? "");
          const history = Array.isArray(p.history) ? p.history : [];
          const lastDelay =
            history.length > 0 ? (history[history.length - 1] as Record<string, unknown>).delay : null;

          if (groupTypes.has(type)) {
            const all = Array.isArray(p.all) ? p.all : [];
            groups.push({
              name,
              type,
              now: p.now ?? null,
              memberCount: all.length,
              lastDelayMs: lastDelay,
            });
          } else if (includeNodes) {
            nodes.push({
              name,
              type,
              udp: p.udp ?? null,
              alive: p.alive ?? null,
              lastDelayMs: lastDelay,
            });
          }
        }

        return jsonResult({
          groupCount: groups.length,
          groups,
          ...(includeNodes ? { nodeCount: nodes.length, nodes } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 3. 切换策略组节点
  server.tool(
    "openclash_proxy_select",
    "Switch the selected member of a Selector proxy group via Mihomo API.",
    {
      group: z.string().min(1).describe("Exact Selector group name, e.g. 'AI 策略'."),
      target: z.string().min(1).describe("Exact member proxy or sub-group name."),
    },
    async ({ group, target }) => {
      try {
        await mihomo.selectProxy(group, target);
        return jsonResult({ ok: true, group, selected: target });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 4. 节点或策略组测速
  server.tool(
    "openclash_proxy_delay",
    "Measure latency of a proxy node or an entire proxy group via Mihomo API.",
    {
      target: z.string().min(1).describe("Proxy name or proxy group name."),
      isGroup: z
        .boolean()
        .default(true)
        .describe("Set true to benchmark all members of a group; false for a single proxy."),
      url: z
        .string()
        .default("http://www.gstatic.com/generate_204")
        .describe("Health check test URL."),
      timeoutMs: z.number().int().min(500).max(15000).default(5000),
    },
    async ({ target, isGroup, url, timeoutMs }) => {
      try {
        const result = isGroup
          ? await mihomo.testGroupDelay(target, url, timeoutMs)
          : await mihomo.testProxyDelay(target, url, timeoutMs);
        return jsonResult({ target, isGroup, result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 5. 规则列表
  server.tool(
    "openclash_rules_list",
    "List currently active Mihomo routing rules with pagination and optional keyword/policy filter.",
    {
      keyword: z.string().optional().describe("Case-insensitive substring match on payload or type."),
      policy: z.string().optional().describe("Exact or substring match on proxy policy."),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(50),
    },
    async ({ keyword, policy, offset, limit }) => {
      try {
        const { rules } = await mihomo.getRules();
        let filtered = rules;
        if (keyword) {
          const kw = keyword.toLowerCase();
          filtered = filtered.filter(
            (r) =>
              String(r.payload ?? "").toLowerCase().includes(kw) ||
              String(r.type ?? "").toLowerCase().includes(kw)
          );
        }
        if (policy) {
          const p = policy.toLowerCase();
          filtered = filtered.filter((r) => String(r.proxy ?? "").toLowerCase().includes(p));
        }
        return jsonResult({
          total: rules.length,
          matched: filtered.length,
          offset,
          items: filtered.slice(offset, offset + limit),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 6. Providers 查询与更新
  server.tool(
    "openclash_providers_manage",
    "List proxy-providers and rule-providers status, or trigger an immediate refresh for one provider.",
    {
      action: z.enum(["list", "update_proxy_provider", "update_rule_provider"]).default("list"),
      name: z.string().optional().describe("Provider name required when updating."),
    },
    async ({ action, name }) => {
      try {
        if (action === "update_proxy_provider") {
          if (!name) throw new Error("Parameter 'name' is required.");
          await mihomo.updateProxyProvider(name);
          return jsonResult({ ok: true, updated: "proxy-provider", name });
        }
        if (action === "update_rule_provider") {
          if (!name) throw new Error("Parameter 'name' is required.");
          await mihomo.updateRuleProvider(name);
          return jsonResult({ ok: true, updated: "rule-provider", name });
        }

        const [proxyP, ruleP] = await Promise.all([
          mihomo.getProxyProviders(),
          mihomo.getRuleProviders(),
        ]);

        const proxyProviders = Object.entries(proxyP.providers ?? {}).map(([k, v]) => ({
          name: k,
          vehicleType: v.vehicleType,
          updatedAt: v.updatedAt,
          proxyCount: Array.isArray(v.proxies) ? v.proxies.length : 0,
        }));
        const ruleProviders = Object.entries(ruleP.providers ?? {}).map(([k, v]) => ({
          name: k,
          behavior: v.behavior,
          format: v.format,
          vehicleType: v.vehicleType,
          ruleCount: v.ruleCount,
          updatedAt: v.updatedAt,
        }));

        return jsonResult({ proxyProviders, ruleProviders });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 7. 活跃连接聚合统计
  server.tool(
    "openclash_connections_summary",
    "Summarize active Mihomo connections: total upload/download, memory, and top hosts/chains/rules.",
    {
      topN: z.number().int().min(1).max(50).default(15),
      keyword: z.string().optional().describe("Optional filter on host, rule, or chain."),
    },
    async ({ topN, keyword }) => {
      try {
        const data = await mihomo.getConnections();
        let conns = data.connections ?? [];
        if (keyword) {
          const kw = keyword.toLowerCase();
          conns = conns.filter((c) => {
            const meta = (c.metadata ?? {}) as Record<string, unknown>;
            const host = String(meta.host || meta.destinationIP || "").toLowerCase();
            const rule = String(c.rule ?? "").toLowerCase();
            const chains = Array.isArray(c.chains) ? c.chains.join(" ").toLowerCase() : "";
            return host.includes(kw) || rule.includes(kw) || chains.includes(kw);
          });
        }

        const byHost = new Map<string, { count: number; upload: number; download: number }>();
        const byChain = new Map<string, number>();

        for (const c of conns) {
          const meta = (c.metadata ?? {}) as Record<string, unknown>;
          const host = String(meta.host || meta.destinationIP || "unknown");
          const cur = byHost.get(host) ?? { count: 0, upload: 0, download: 0 };
          cur.count += 1;
          cur.upload += Number(c.upload ?? 0);
          cur.download += Number(c.download ?? 0);
          byHost.set(host, cur);

          const chain = Array.isArray(c.chains) ? c.chains.join(" -> ") : "unknown";
          byChain.set(chain, (byChain.get(chain) ?? 0) + 1);
        }

        const topHosts = [...byHost.entries()]
          .sort((a, b) => b[1].count - a[1].count)
          .slice(0, topN)
          .map(([host, stat]) => ({ host, ...stat }));

        const topChains = [...byChain.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, topN)
          .map(([chain, count]) => ({ chain, count }));

        return jsonResult({
          downloadTotal: data.downloadTotal,
          uploadTotal: data.uploadTotal,
          memoryBytes: data.memory ?? null,
          activeCount: conns.length,
          topHosts,
          topChains,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 8. 关闭连接
  server.tool(
    "openclash_connections_close",
    "Close one active connection by id, or close all active connections (useful after switching policies).",
    {
      connectionId: z.string().optional().describe("Specific connection ID to close; omit to close all."),
    },
    async ({ connectionId }) => {
      try {
        if (connectionId) {
          await mihomo.closeConnection(connectionId);
          return jsonResult({ ok: true, closed: connectionId });
        }
        await mihomo.closeAllConnections();
        return jsonResult({ ok: true, closed: "all" });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 9. 读取 OpenWrt UCI OpenClash 配置
  server.tool(
    "openclash_uci_get",
    "Read OpenWrt UCI openclash.config settings (read-only) to inspect config_path, en_mode, DNS override flags, etc.",
    {},
    async () => {
      try {
        const uci = await ssh.getUciOpenclash();
        return jsonResult({ uci });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 10. 列出路由器上的配置文件与备份
  server.tool(
    "openclash_config_list",
    "List YAML config files in /etc/openclash/config and backups in /etc/openclash/config/backup, marking the UCI active config.",
    {},
    async () => {
      try {
        const list = await ssh.listConfigs();
        return jsonResult(list);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 11. 读取路由器上的指定配置文件
  server.tool(
    "openclash_config_get",
    "Read a YAML configuration file from /etc/openclash/config. Omit filename to read the currently active UCI config.",
    {
      filename: z
        .string()
        .optional()
        .describe("Filename inside /etc/openclash/config, e.g. 'openclash-tokyo-optimized.yaml'."),
      offset: z.number().int().min(0).default(0).describe("Character offset for paginated reading."),
      maxChars: z.number().int().min(1000).max(60000).default(30000),
    },
    async ({ filename, offset, maxChars }) => {
      try {
        let targetPath: string;
        if (filename) {
          targetPath = path.posix.join(cfg.openclashConfigDir, assertSafeConfigName(filename));
        } else {
          const uci = await ssh.getUciOpenclash();
          if (!uci.config_path) {
            throw new Error("No filename specified and UCI openclash.config.config_path is empty.");
          }
          targetPath = uci.config_path;
        }
        const full = await ssh.readRemoteFile(targetPath);
        const slice = full.slice(offset, offset + maxChars);
        return jsonResult({
          path: targetPath,
          totalChars: full.length,
          offset,
          truncated: offset + slice.length < full.length,
          nextOffset: offset + slice.length < full.length ? offset + slice.length : null,
          content: slice,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 12. 干跑校验 YAML（本地 YAML+RE2 + 路由器 clash_meta -t）
  server.tool(
    "openclash_config_validate",
    "Validate candidate OpenClash YAML locally (YAML + Go RE2 regex check) and on the router with `clash_meta -t` without saving.",
    {
      content: z.string().min(1).describe("Full YAML text to validate."),
    },
    async ({ content }) => {
      try {
        const result = await ssh.validateOnRouter(content);
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 13. 安全写入配置（必经校验 + 自动备份 + 原子替换 + 可选热重载）
  server.tool(
    "openclash_config_write",
    "Safely write a YAML config to /etc/openclash/config/<filename>: enforces local YAML/RE2 check, router `clash_meta -t` validation, automatic timestamped backup, atomic replace, and optional Mihomo hot reload.",
    {
      filename: z.string().min(1).describe("Target filename ending with .yaml or .yml."),
      content: z.string().min(1).describe("Full UTF-8 YAML content."),
      reloadIfActive: z
        .boolean()
        .default(false)
        .describe("If true and this file is the active config, trigger Mihomo API hot reload immediately."),
    },
    async ({ filename, content, reloadIfActive }) => {
      try {
        const saved = await ssh.writeConfigSafely(filename, content);
        let reloaded = false;
        let reloadNote = "not requested";
        if (reloadIfActive) {
          const uci = await ssh.getUciOpenclash();
          if (uci.config_path === saved.path) {
            await mihomo.reloadConfig(saved.path);
            reloaded = true;
            reloadNote = "hot-reloaded via Mihomo API";
          } else {
            reloadNote = `skipped: active UCI config is "${uci.config_path ?? "unset"}", not "${saved.path}"`;
          }
        }
        return jsonResult({ ...saved, reloaded, reloadNote });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 14. 切换 UCI 生效配置
  server.tool(
    "openclash_config_switch",
    "Validate an existing config file in /etc/openclash/config with `clash_meta -t` and set UCI openclash.config.config_path to it.",
    {
      filename: z.string().min(1).describe("Existing YAML filename in /etc/openclash/config."),
      applyMode: z
        .enum(["none", "reload", "restart"])
        .default("none")
        .describe("none: only update UCI; reload: Mihomo API hot reload; restart: /etc/init.d/openclash restart."),
    },
    async ({ filename, applyMode }) => {
      try {
        const switched = await ssh.switchActiveConfig(filename);
        let applyResult: unknown = "uci_only";
        if (applyMode === "reload") {
          await mihomo.reloadConfig(switched.configPath);
          applyResult = "reloaded_via_mihomo_api";
        } else if (applyMode === "restart") {
          applyResult = await ssh.restartOpenclash();
        }
        return jsonResult({ ...switched, applyMode, applyResult });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 15. 回滚历史备份
  server.tool(
    "openclash_config_rollback",
    "Restore a backup file from /etc/openclash/config/backup back to /etc/openclash/config after kernel validation.",
    {
      backupFilename: z
        .string()
        .min(1)
        .describe("Exact backup filename reported by openclash_config_list."),
      reloadAfter: z
        .boolean()
        .default(false)
        .describe("Trigger Mihomo hot reload after rollback if target is active."),
    },
    async ({ backupFilename, reloadAfter }) => {
      try {
        const res = await ssh.rollbackConfig(backupFilename);
        let reloaded = false;
        if (reloadAfter) {
          const uci = await ssh.getUciOpenclash();
          if (uci.config_path === res.restoredTo) {
            await mihomo.reloadConfig(res.restoredTo);
            reloaded = true;
          }
        }
        return jsonResult({ ...res, reloaded });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 16. 读取 OpenClash 日志
  server.tool(
    "openclash_logs_get",
    "Read the tail of /tmp/openclash.log on the router with optional keyword filter.",
    {
      lines: z.number().int().min(1).max(1000).default(100),
      keyword: z.string().optional().describe("Case-insensitive filter substring."),
    },
    async ({ lines, keyword }) => {
      try {
        const text = await ssh.getLogs(lines, keyword);
        return jsonResult({ linesRequested: lines, keyword: keyword ?? null, log: text });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // 17. 服务控制（status / reload / restart）
  server.tool(
    "openclash_service_action",
    "Check status, hot-reload via Mihomo API (zero drop), or safely restart OpenClash (/etc/init.d/openclash restart after mandatory `clash_meta -t` check).",
    {
      action: z.enum(["status", "reload", "restart"]),
    },
    async ({ action }) => {
      try {
        if (action === "status") {
          const [svc, version] = await Promise.all([
            ssh.getServiceStatus(),
            mihomo.getVersion().catch((e) => ({ error: String(e) })),
          ]);
          return jsonResult({ service: svc, mihomoVersion: version });
        }
        if (action === "reload") {
          const uci = await ssh.getUciOpenclash();
          if (uci.config_path) {
            const check = await ssh.validateExistingPathOnRouter(uci.config_path);
            if (!check.valid) {
              throw new Error(`Refused reload; active config failed validation:\n${check.kernelOutput}`);
            }
          }
          await mihomo.reloadConfig(uci.config_path);
          return jsonResult({ ok: true, action: "reload", configPath: uci.config_path ?? null });
        }
        const restarted = await ssh.restartOpenclash();
        return jsonResult({ ok: true, action: "restart", ...restarted });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
