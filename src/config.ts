import "dotenv/config";

export interface AppConfig {
  mcpHost: string;
  mcpPort: number;
  mcpAuthToken: string;
  routerSshHost: string;
  routerSshPort: number;
  routerSshUser: string;
  routerSshPrivateKeyPath: string;
  routerSshPassphrase?: string;
  routerSshTimeoutMs: number;
  routerSocks5Proxy?: string;
  openclashHomeDir: string;
  openclashConfigDir: string;
  openclashBackupDir: string;
  openclashCoreBin: string;
  openclashLogFile: string;
  mihomoApiUrl: string;
  mihomoApiSecret: string;
  mihomoApiTimeoutMs: number;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid numeric environment variable ${name}: ${raw}`);
  }
  return parsed;
}

function optionalSocks5Env(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`Invalid URL for ${name}: ${raw}`);
  }
  if (u.protocol !== "socks5:" && u.protocol !== "socks5h:") {
    throw new Error(`${name} must start with socks5:// or socks5h:// (got ${u.protocol})`);
  }
  return raw;
}

export function loadConfig(): AppConfig {
  const mcpHost = process.env.MCP_HOST?.trim() || "127.0.0.1";
  const mcpAuthToken = requiredEnv("MCP_AUTH_TOKEN");
  if (mcpAuthToken === "REPLACE_WITH_64_HEX_SECRET" || mcpAuthToken.length < 16) {
    throw new Error("MCP_AUTH_TOKEN must be a strong secret (>= 16 chars, not placeholder).");
  }

  return {
    mcpHost,
    mcpPort: numberEnv("MCP_PORT", 8788),
    mcpAuthToken,
    routerSshHost: requiredEnv("ROUTER_SSH_HOST"),
    routerSshPort: numberEnv("ROUTER_SSH_PORT", 22),
    routerSshUser: process.env.ROUTER_SSH_USER?.trim() || "root",
    routerSshPrivateKeyPath: requiredEnv("ROUTER_SSH_PRIVATE_KEY_PATH"),
    routerSshPassphrase: process.env.ROUTER_SSH_PASSPHRASE?.trim() || undefined,
    routerSshTimeoutMs: numberEnv("ROUTER_SSH_TIMEOUT_MS", 15000),
    routerSocks5Proxy: optionalSocks5Env("ROUTER_SOCKS5_PROXY"),
    openclashHomeDir: process.env.OPENCLASH_HOME_DIR?.trim() || "/etc/openclash",
    openclashConfigDir: process.env.OPENCLASH_CONFIG_DIR?.trim() || "/etc/openclash/config",
    openclashBackupDir: process.env.OPENCLASH_BACKUP_DIR?.trim() || "/etc/openclash/config/backup",
    openclashCoreBin: process.env.OPENCLASH_CORE_BIN?.trim() || "/etc/openclash/core/clash_meta",
    openclashLogFile: process.env.OPENCLASH_LOG_FILE?.trim() || "/tmp/openclash.log",
    mihomoApiUrl: (process.env.MIHOMO_API_URL?.trim() || `http://${requiredEnv("ROUTER_SSH_HOST")}:9090`).replace(/\/+$/, ""),
    mihomoApiSecret: process.env.MIHOMO_API_SECRET?.trim() || "",
    mihomoApiTimeoutMs: numberEnv("MIHOMO_API_TIMEOUT_MS", 10000),
  };
}
