import http from "node:http";
import https from "node:https";
import { SocksProxyAgent } from "socks-proxy-agent";
import type { AppConfig } from "./config.js";

export interface MihomoRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  timeoutMs?: number;
}

export class MihomoClient {
  private readonly socksAgent?: SocksProxyAgent;

  constructor(private readonly cfg: AppConfig) {
    if (cfg.routerSocks5Proxy) {
      this.socksAgent = new SocksProxyAgent(cfg.routerSocks5Proxy);
    }
  }

  private buildHeaders(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.cfg.mihomoApiSecret) {
      headers.Authorization = `Bearer ${this.cfg.mihomoApiSecret}`;
    }
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  private requestViaSocks(
    urlStr: string,
    method: string,
    headers: Record<string, string>,
    bodyText: string | undefined,
    timeoutMs: number
  ): Promise<{ status: number; statusText: string; text: string }> {
    return new Promise((resolve, reject) => {
      const target = new URL(urlStr);
      const client = target.protocol === "https:" ? https : http;
      const reqHeaders: Record<string, string | number> = { ...headers };
      if (bodyText !== undefined) {
        reqHeaders["Content-Length"] = Buffer.byteLength(bodyText, "utf8");
      }

      const req = client.request(
        target,
        {
          method,
          headers: reqHeaders,
          agent: this.socksAgent,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              statusText: res.statusMessage ?? "",
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error(`Mihomo API request via SOCKS5 timed out after ${timeoutMs}ms`));
      });
      req.on("error", reject);

      if (bodyText !== undefined) {
        req.write(bodyText, "utf8");
      }
      req.end();
    });
  }

  async request<T = unknown>(path: string, opts: MihomoRequestOptions = {}): Promise<T> {
    const method = opts.method ?? "GET";
    const url = `${this.cfg.mihomoApiUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const timeoutMs = opts.timeoutMs ?? this.cfg.mihomoApiTimeoutMs;
    const hasBody = opts.body !== undefined;
    const bodyText = hasBody ? JSON.stringify(opts.body) : undefined;
    const headers = this.buildHeaders(hasBody);

    let status: number;
    let statusText: string;
    let text: string;

    if (this.socksAgent) {
      const res = await this.requestViaSocks(url, method, headers, bodyText, timeoutMs);
      status = res.status;
      statusText = res.statusText;
      text = res.text;
    } else {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const resp = await fetch(url, {
          method,
          headers,
          body: bodyText,
          signal: controller.signal,
        });
        status = resp.status;
        statusText = resp.statusText;
        text = await resp.text();
      } finally {
        clearTimeout(timeout);
      }
    }

    if (status < 200 || status >= 300) {
      throw new Error(`Mihomo API ${method} ${path} failed (${status}): ${text || statusText}`);
    }
    if (!text.trim()) {
      return undefined as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  getVersion(): Promise<Record<string, unknown>> {
    return this.request("/version");
  }

  getConfigs(): Promise<Record<string, unknown>> {
    return this.request("/configs");
  }

  reloadConfig(path?: string): Promise<void> {
    const body = path ? { path } : { path: "" };
    return this.request("/configs?force=true", { method: "PUT", body });
  }

  getProxies(): Promise<{ proxies: Record<string, Record<string, unknown>> }> {
    return this.request("/proxies");
  }

  selectProxy(group: string, name: string): Promise<void> {
    return this.request(`/proxies/${encodeURIComponent(group)}`, {
      method: "PUT",
      body: { name },
    });
  }

  testProxyDelay(name: string, url: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ url, timeout: String(timeoutMs) }).toString();
    return this.request(`/proxies/${encodeURIComponent(name)}/delay?${qs}`, {
      timeoutMs: timeoutMs + 5000,
    });
  }

  testGroupDelay(group: string, url: string, timeoutMs: number): Promise<Record<string, number>> {
    const qs = new URLSearchParams({ url, timeout: String(timeoutMs) }).toString();
    return this.request(`/group/${encodeURIComponent(group)}/delay?${qs}`, {
      timeoutMs: timeoutMs + 10000,
    });
  }

  getRules(): Promise<{ rules: Array<Record<string, unknown>> }> {
    return this.request("/rules");
  }

  getProxyProviders(): Promise<{ providers: Record<string, Record<string, unknown>> }> {
    return this.request("/providers/proxies");
  }

  updateProxyProvider(name: string): Promise<void> {
    return this.request(`/providers/proxies/${encodeURIComponent(name)}`, {
      method: "PUT",
      timeoutMs: 30000,
    });
  }

  getRuleProviders(): Promise<{ providers: Record<string, Record<string, unknown>> }> {
    return this.request("/providers/rules");
  }

  updateRuleProvider(name: string): Promise<void> {
    return this.request(`/providers/rules/${encodeURIComponent(name)}`, {
      method: "PUT",
      timeoutMs: 30000,
    });
  }

  getConnections(): Promise<{
    downloadTotal: number;
    uploadTotal: number;
    memory?: number;
    connections: Array<Record<string, unknown>>;
  }> {
    return this.request("/connections");
  }

  closeAllConnections(): Promise<void> {
    return this.request("/connections", { method: "DELETE" });
  }

  closeConnection(id: string): Promise<void> {
    return this.request(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
  }
}
