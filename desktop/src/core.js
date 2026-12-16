// 桌面外壳的纯逻辑（无 electron 依赖）：配置校验、relay 子进程 env、自启条目。
// 可被 node --test 直接测（见 test/core.test.js）。
"use strict";

const { t } = require("./renderer/i18n");

const DEFAULT_PORT = 11333;
// 桌面壳只监听回环（不提供切非回环的开关；将来要局域网直连再加）
const LOOPBACK_HOST = "127.0.0.1";

function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase();
  return h === "localhost" || h === "::1" || /^127\./.test(h);
}

/** 带 code 的错误：message 保持英文（日志/测试可用），UI 用 code 查 i18n 字典 */
function configError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** 校验并归一化配置；不合法时抛 Error（文案直接展示给用户） */
function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const centerUrl = String(src.centerUrl || "").trim().replace(/\/+$/, "");
  if (!centerUrl) throw configError("Center URL is required", "err.centerUrlRequired");
  let parsed;
  try {
    parsed = new URL(centerUrl);
  } catch {
    throw configError("Center URL is not a valid URL", "err.centerUrlInvalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw configError("Center URL must start with http:// or https://", "err.centerUrlScheme");
  }
  const port = src.port === undefined || src.port === "" ? DEFAULT_PORT : Number(src.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw configError("Port must be an integer between 1 and 65535", "err.port");
  }
  const deviceName = String(src.deviceName || "").trim() || "relay-desktop";
  const vk = String(src.vk || "").trim();
  return {
    centerUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ""),
    deviceName,
    port,
    hostname: LOOPBACK_HOST,
    vk,
  };
}

/** 中心的 host 是否在环回/内网（字面私网 IP、localhost、*.local）。域名不做 DNS 解析。 */
function isPrivateCenterHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h === "::1" || h.startsWith("fe80:") || /^f[cd]/.test(h)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** relay 的客户端 base URL（复制给外部用；监听 0.0.0.0 时本机仍走回环） */
function baseUrl(cfg) {
  return `http://${LOOPBACK_HOST}:${cfg.port}`;
}

/** 主进程自己去查 /pair/status 时用的地址（监听 0.0.0.0 时走回环也能连上） */
function statusBaseUrl(cfg) {
  return `http://${isLoopbackHost(cfg.hostname) ? cfg.hostname : LOOPBACK_HOST}:${cfg.port}`;
}

/**
 * 构造 relay 子进程 env：
 * - 只透传运行所需的最小集合（其余继承的 env 里可能有中心专用变量）
 * - 中心专用变量必须剥掉，否则 relay 的启动自检会拒绝启动
 * - vk 不走 env（/proc/PID/environ 可读），由调用方经 IPC 注入
 */
function relayEnv(cfg, paths, inheritedEnv) {
  const env = { ...(inheritedEnv || process.env) };
  for (const name of [
    "SQLITE_DATABASE_PATH",
    "ADMIN_API_KEY",
    "LOCAL_ADMIN_BYPASS",
    "GATEWAY_SECRET",
    "RELAY_VK",
  ]) {
    delete env[name];
  }
  env.CENTER_URL = cfg.centerUrl;
  env.HOSTNAME = cfg.hostname;
  env.PORT = String(cfg.port);
  env.RELAY_STATE_PATH = paths.statePath;
  env.RELAY_DEVICE_NAME = cfg.deviceName;
  env.RELAY_PAIR_PAGE = "local";
  const allowPrivate = inheritedEnv ? inheritedEnv.ALLOW_PRIVATE_UPSTREAMS : process.env.ALLOW_PRIVATE_UPSTREAMS;
  if (allowPrivate) {
    env.ALLOW_PRIVATE_UPSTREAMS = allowPrivate;
  } else if (isPrivateCenterHost(new URL(cfg.centerUrl).hostname)) {
    // 中心在环回/内网（含明文 http）：relay 的启动自检与出站守卫都要这个开关，
    // 否则 CENTER_URL 填 http://192.168.x.x:3000 会直接拒启动。公网 host 仍必须 https。
    env.ALLOW_PRIVATE_UPSTREAMS = "true";
  }
  return env;
}

/** Linux 开机自启条目（Windows 走 app.setLoginItemSettings） */
function autostartDesktopEntry(execPath, args) {
  const quoted = [execPath, ...(args || [])]
    .map((part) => (/[\s"]/.test(part) ? `"${String(part).replace(/"/g, '\\"')}"` : part))
    .join(" ");
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Token Tracker Relay",
    "Comment=Token Tracker relay (desktop tray)",
    `Exec=${quoted}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

/**
 * 「Copy For Agent」的粘贴文本：BYOK 配置（base url + key）+ 取模型 / 测试请求的办法。
 * cfg 是 normalizeConfig 后的配置（vk 明文只在主进程内存里，不进 renderer）。
 */
function agentInstructions(cfg, locale) {
  const url = baseUrl(cfg);
  // 没配 vk 时命令里的 key 用占位符（客户端得自带中心建的 vk）
  const key = cfg.vk || "<your-key>";
  return [
    t(locale, "agent.header"),
    "",
    t(locale, "agent.baseUrlOpenAI", { url }),
    t(locale, "agent.baseUrlRoot", { url }),
    cfg.vk ? t(locale, "agent.keyConfigured", { key: cfg.vk }) : t(locale, "agent.keyNone"),
    "",
    t(locale, "agent.modelsTitle"),
    `  ${t(locale, "agent.modelsCmd", { url, key })}`,
    "",
    t(locale, "agent.chatTitle"),
    `  ${t(locale, "agent.chatCmd", { url, key })}`,
    "",
    t(locale, "agent.checkNote"),
  ].join("\n");
}

module.exports = {
  DEFAULT_PORT,
  LOOPBACK_HOST,
  isLoopbackHost,
  normalizeConfig,
  isPrivateCenterHost,
  baseUrl,
  statusBaseUrl,
  relayEnv,
  autostartDesktopEntry,
  agentInstructions,
};
