import { readFileSync } from "node:fs";
import type net from "node:net";
import path from "node:path";
import yaml from "js-yaml";
import { SocksClient } from "socks";
import { Client, type ConnectConfig } from "ssh2";
import type { AppConfig } from "./config.js";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

const SAFE_CONFIG_FILENAME = /^[A-Za-z0-9._-]+\.(ya?ml)$/;
const SAFE_BACKUP_FILENAME = /^[A-Za-z0-9._-]+\.(ya?ml)\.[0-9TZ-]+\.bak$/;

export function assertSafeConfigName(name: string): string {
  const trimmed = name.trim();
  if (!SAFE_CONFIG_FILENAME.test(trimmed) || trimmed.includes("..")) {
    throw new Error(
      `Invalid config filename "${name}". Only [A-Za-z0-9._-] ending with .yaml or .yml is allowed.`
    );
  }
  return trimmed;
}

export function assertSafeBackupName(name: string): string {
  const trimmed = name.trim();
  if (!SAFE_BACKUP_FILENAME.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid backup filename "${name}".`);
  }
  return trimmed;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface LocalYamlCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function checkYamlLocally(content: string): LocalYamlCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  let parsed: unknown;
  try {
    parsed = yaml.load(content);
  } catch (err) {
    errors.push(`YAML syntax error: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, errors, warnings };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    errors.push("Top-level YAML document must be a mapping object.");
    return { ok: false, errors, warnings };
  }

  const doc = parsed as Record<string, unknown>;
  const groups = Array.isArray(doc["proxy-groups"]) ? doc["proxy-groups"] : [];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const rec = g as Record<string, unknown>;
    const groupName = String(rec.name ?? "<unnamed>");
    for (const key of ["filter", "exclude-filter"] as const) {
      const pat = rec[key];
      if (typeof pat === "string" && /\(\?[=!<]/.test(pat)) {
        errors.push(
          `Group "${groupName}" ${key} uses PCRE lookaround (?= / (?! / (?<= / (?<!), which is unsupported by Go RE2 in Mihomo.`
        );
      }
    }
  }

  if (!doc.rules || !Array.isArray(doc.rules) || doc.rules.length === 0) {
    warnings.push("No routing rules found under `rules:`.");
  }

  return { ok: errors.length === 0, errors, warnings };
}

export class RouterSshClient {
  private cachedPrivateKey?: Buffer;

  constructor(private readonly cfg: AppConfig) {}

  private getPrivateKey(): Buffer {
    if (!this.cachedPrivateKey) {
      this.cachedPrivateKey = readFileSync(this.cfg.routerSshPrivateKeyPath);
    }
    return this.cachedPrivateKey;
  }

  private async openSocks5Socket(): Promise<net.Socket> {
    const proxyUrl = new URL(this.cfg.routerSocks5Proxy!);
    const proxyHost = proxyUrl.hostname;
    const proxyPort = Number(proxyUrl.port || 1080);
    const { socket } = await SocksClient.createConnection({
      proxy: {
        host: proxyHost,
        port: proxyPort,
        type: 5,
        ...(proxyUrl.username
          ? {
              userId: decodeURIComponent(proxyUrl.username),
              password: decodeURIComponent(proxyUrl.password),
            }
          : {}),
      },
      command: "connect",
      destination: {
        host: this.cfg.routerSshHost,
        port: this.cfg.routerSshPort,
      },
      timeout: this.cfg.routerSshTimeoutMs,
    });
    return socket;
  }

  private async withConnection<T>(fn: (conn: Client) => Promise<T>): Promise<T> {
    let tunneledSocket: net.Socket | undefined;
    if (this.cfg.routerSocks5Proxy) {
      tunneledSocket = await this.openSocks5Socket();
    }

    return new Promise<T>((resolve, reject) => {
      const conn = new Client();
      let settled = false;

      const finish = (err: unknown, val?: T) => {
        if (settled) return;
        settled = true;
        conn.end();
        if (tunneledSocket && !tunneledSocket.destroyed) {
          tunneledSocket.destroy();
        }
        if (err) reject(err);
        else resolve(val as T);
      };

      const connectOpts: ConnectConfig = {
        username: this.cfg.routerSshUser,
        privateKey: this.getPrivateKey(),
        passphrase: this.cfg.routerSshPassphrase,
        readyTimeout: this.cfg.routerSshTimeoutMs,
        ...(tunneledSocket
          ? { sock: tunneledSocket }
          : { host: this.cfg.routerSshHost, port: this.cfg.routerSshPort }),
      };

      conn
        .on("ready", () => {
          fn(conn).then(
            (res) => finish(null, res),
            (err) => finish(err)
          );
        })
        .on("error", (err) => finish(err))
        .connect(connectOpts);
    });
  }

  async exec(command: string, timeoutMs = 30000, stdinData?: Buffer): Promise<ExecResult> {
    return this.withConnection(
      (conn) =>
        new Promise<ExecResult>((resolve, reject) => {
          const outChunks: Buffer[] = [];
          const errChunks: Buffer[] = [];
          let timedOut = false;

          const timer = setTimeout(() => {
            timedOut = true;
            conn.end();
            reject(new Error(`SSH command timed out after ${timeoutMs}ms: ${command}`));
          }, timeoutMs);

          conn.exec(command, (err, stream) => {
            if (err) {
              clearTimeout(timer);
              return reject(err);
            }
            stream.on("data", (chunk: Buffer) => outChunks.push(chunk));
            stream.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
            stream.on("close", (code: number | null) => {
              clearTimeout(timer);
              if (!timedOut) {
                resolve({
                  code: code ?? 0,
                  stdout: Buffer.concat(outChunks).toString("utf8"),
                  stderr: Buffer.concat(errChunks).toString("utf8"),
                });
              }
            });
            if (stdinData !== undefined) {
              stream.end(stdinData);
            }
          });
        })
    );
  }

  // 纯 SSH 管道读写，无需在 OpenWrt Dropbear 上额外安装 openssh-sftp-server
  async readRemoteFile(remotePath: string): Promise<string> {
    const res = await this.exec(`cat -- ${shellQuote(remotePath)}`, 30000);
    if (res.code !== 0) {
      throw new Error(`Failed to read ${remotePath}: ${res.stderr || res.stdout}`);
    }
    return res.stdout;
  }

  async writeRemoteFile(remotePath: string, content: string): Promise<void> {
    const buf = Buffer.from(content, "utf8");
    const res = await this.exec(`cat > ${shellQuote(remotePath)} && chmod 644 ${shellQuote(remotePath)}`, 30000, buf);
    if (res.code !== 0) {
      throw new Error(`Failed to write ${remotePath}: ${res.stderr || res.stdout}`);
    }
  }

  async getUciOpenclash(): Promise<Record<string, string>> {
    const res = await this.exec("uci show openclash.config 2>/dev/null || true");
    const out: Record<string, string> = {};
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.match(/^openclash\.config\.([^=]+)=(.*)$/);
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
        val = val.slice(1, -1);
      }
      out[m[1]] = val;
    }
    return out;
  }

  async listConfigs(): Promise<{
    activeConfigPath: string | null;
    configs: Array<{ name: string; sizeBytes: number; active: boolean }>;
    backups: Array<{ name: string; sizeBytes: number }>;
  }> {
    const uci = await this.getUciOpenclash();
    const activeConfigPath = uci.config_path ?? null;

    const listDir = async (dir: string, pattern: RegExp) => {
      const cmd = `if [ -d ${shellQuote(dir)} ]; then for f in ${shellQuote(dir)}/*; do [ -f "$f" ] && printf '%s\\t%s\\n' "$(basename "$f")" "$(wc -c < "$f" | tr -d ' ')"; done; fi`;
      const res = await this.exec(cmd);
      const items: Array<{ name: string; sizeBytes: number }> = [];
      for (const line of res.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [name, sizeStr] = line.split("\t");
        if (!name || !pattern.test(name)) continue;
        items.push({ name, sizeBytes: Number(sizeStr) || 0 });
      }
      return items.sort((a, b) => a.name.localeCompare(b.name));
    };

    const configsRaw = await listDir(this.cfg.openclashConfigDir, SAFE_CONFIG_FILENAME);
    const backups = (await listDir(this.cfg.openclashBackupDir, SAFE_BACKUP_FILENAME)).reverse();

    return {
      activeConfigPath,
      configs: configsRaw.map((c) => ({
        ...c,
        active: activeConfigPath === path.posix.join(this.cfg.openclashConfigDir, c.name),
      })),
      backups,
    };
  }

  async validateOnRouter(content: string): Promise<{
    valid: boolean;
    localCheck: LocalYamlCheckResult;
    kernelOutput: string;
  }> {
    const localCheck = checkYamlLocally(content);
    if (!localCheck.ok) {
      return { valid: false, localCheck, kernelOutput: "" };
    }

    const tmpPath = `/tmp/openclash-mcp-check-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.yaml`;
    await this.writeRemoteFile(tmpPath, content);
    try {
      const cmd = `${shellQuote(this.cfg.openclashCoreBin)} -t -d ${shellQuote(
        this.cfg.openclashHomeDir
      )} -f ${shellQuote(tmpPath)} 2>&1`;
      const res = await this.exec(cmd, 30000);
      return {
        valid: res.code === 0,
        localCheck,
        kernelOutput: (res.stdout + res.stderr).trim(),
      };
    } finally {
      await this.exec(`rm -f ${shellQuote(tmpPath)}`).catch(() => {});
    }
  }

  async validateExistingPathOnRouter(remotePath: string): Promise<{
    valid: boolean;
    kernelOutput: string;
  }> {
    const cmd = `${shellQuote(this.cfg.openclashCoreBin)} -t -d ${shellQuote(
      this.cfg.openclashHomeDir
    )} -f ${shellQuote(remotePath)} 2>&1`;
    const res = await this.exec(cmd, 30000);
    return {
      valid: res.code === 0,
      kernelOutput: (res.stdout + res.stderr).trim(),
    };
  }

  async writeConfigSafely(
    filename: string,
    content: string
  ): Promise<{
    path: string;
    backupPath: string | null;
    kernelOutput: string;
    warnings: string[];
  }> {
    const safeName = assertSafeConfigName(filename);
    const validation = await this.validateOnRouter(content);
    if (!validation.valid) {
      const detail =
        validation.localCheck.errors.join("; ") || validation.kernelOutput || "Validation failed";
      throw new Error(`Refused to save invalid config "${safeName}": ${detail}`);
    }

    const targetPath = path.posix.join(this.cfg.openclashConfigDir, safeName);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupName = `${safeName}.${stamp}.bak`;
    const backupPath = path.posix.join(this.cfg.openclashBackupDir, backupName);
    const stagedPath = path.posix.join(this.cfg.openclashConfigDir, `.${safeName}.staging.${Date.now()}`);

    await this.exec(`mkdir -p ${shellQuote(this.cfg.openclashConfigDir)} ${shellQuote(this.cfg.openclashBackupDir)}`);

    let createdBackup: string | null = null;
    const existsRes = await this.exec(`test -f ${shellQuote(targetPath)} && echo YES || echo NO`);
    if (existsRes.stdout.trim() === "YES") {
      const cpRes = await this.exec(`cp -p ${shellQuote(targetPath)} ${shellQuote(backupPath)}`);
      if (cpRes.code !== 0) {
        throw new Error(`Failed to create backup before writing: ${cpRes.stderr || cpRes.stdout}`);
      }
      createdBackup = backupPath;
    }

    await this.writeRemoteFile(stagedPath, content);
    const mvRes = await this.exec(`mv -f ${shellQuote(stagedPath)} ${shellQuote(targetPath)}`);
    if (mvRes.code !== 0) {
      await this.exec(`rm -f ${shellQuote(stagedPath)}`).catch(() => {});
      throw new Error(`Failed to atomically move staged config: ${mvRes.stderr || mvRes.stdout}`);
    }

    return {
      path: targetPath,
      backupPath: createdBackup,
      kernelOutput: validation.kernelOutput,
      warnings: validation.localCheck.warnings,
    };
  }

  async rollbackConfig(backupFilename: string): Promise<{
    restoredTo: string;
    fromBackup: string;
    preRollbackBackup: string | null;
    kernelOutput: string;
  }> {
    const safeBackup = assertSafeBackupName(backupFilename);
    const m = safeBackup.match(/^([A-Za-z0-9._-]+\.ya?ml)\.[0-9TZ-]+\.bak$/);
    if (!m) {
      throw new Error(`Cannot determine target config filename from backup "${safeBackup}".`);
    }
    const targetName = assertSafeConfigName(m[1]);
    const backupFullPath = path.posix.join(this.cfg.openclashBackupDir, safeBackup);
    const content = await this.readRemoteFile(backupFullPath);
    const saved = await this.writeConfigSafely(targetName, content);
    return {
      restoredTo: saved.path,
      fromBackup: backupFullPath,
      preRollbackBackup: saved.backupPath,
      kernelOutput: saved.kernelOutput,
    };
  }

  async switchActiveConfig(filename: string): Promise<{
    configPath: string;
    kernelOutput: string;
  }> {
    const safeName = assertSafeConfigName(filename);
    const targetPath = path.posix.join(this.cfg.openclashConfigDir, safeName);
    const existsRes = await this.exec(`test -f ${shellQuote(targetPath)} && echo YES || echo NO`);
    if (existsRes.stdout.trim() !== "YES") {
      throw new Error(`Target config does not exist on router: ${targetPath}`);
    }

    const check = await this.validateExistingPathOnRouter(targetPath);
    if (!check.valid) {
      throw new Error(`Refused to activate invalid config "${targetPath}": ${check.kernelOutput}`);
    }

    const uciRes = await this.exec(
      `uci set openclash.config.config_path=${shellQuote(targetPath)} && uci commit openclash`
    );
    if (uciRes.code !== 0) {
      throw new Error(`Failed to update UCI config_path: ${uciRes.stderr || uciRes.stdout}`);
    }

    return { configPath: targetPath, kernelOutput: check.kernelOutput };
  }

  async getLogs(lines: number, keyword?: string): Promise<string> {
    const safeLines = Math.min(Math.max(Math.floor(lines), 1), 5000);
    const base = `tail -n ${safeLines} ${shellQuote(this.cfg.openclashLogFile)} 2>/dev/null || true`;
    const res = await this.exec(base);
    if (!keyword) return res.stdout;
    const kw = keyword.toLowerCase();
    return res.stdout
      .split(/\r?\n/)
      .filter((l) => l.toLowerCase().includes(kw))
      .join("\n");
  }

  async getServiceStatus(): Promise<{ running: boolean; raw: string }> {
    const res = await this.exec(
      "pgrep -af 'clash_meta|clash' 2>/dev/null || ps w | grep -E '[c]lash_meta|[o]penclash' || true"
    );
    const trimmed = res.stdout.trim();
    return {
      running: trimmed.length > 0,
      raw: trimmed,
    };
  }

  async restartOpenclash(): Promise<{ validatedConfig: string; output: string }> {
    const uci = await this.getUciOpenclash();
    const activePath = uci.config_path;
    if (!activePath) {
      throw new Error("UCI openclash.config.config_path is not set; refusing blind restart.");
    }
    const check = await this.validateExistingPathOnRouter(activePath);
    if (!check.valid) {
      throw new Error(
        `Active config "${activePath}" failed kernel validation; aborted restart to prevent outage:\n${check.kernelOutput}`
      );
    }
    const res = await this.exec("/etc/init.d/openclash restart 2>&1", 60000);
    if (res.code !== 0) {
      throw new Error(`openclash restart exited with code ${res.code}: ${res.stdout}${res.stderr}`);
    }
    return {
      validatedConfig: activePath,
      output: (res.stdout + res.stderr).trim(),
    };
  }
}
