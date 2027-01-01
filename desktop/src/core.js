// 桌面外壳的纯逻辑（无 electron 依赖）：配置校验、relay 子进程 env、自启条目。
// 可被 node --test 直接测（见 test/core.test.js）。
"use strict";

const DEFAULT_PORT = 11333;
// 桌面壳只监听回环（不提供切非回环的开关；将来要局域网直连再加）
const LOOPBACK_HOST = "127.0.0.1";
const THEME_PREFERENCES = ["system", "light", "dark"];

/** 主题偏好只有 system / light / dark，非法值回落 system */
function normalizeThemePreference(value) {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  return THEME_PREFERENCES.indexOf(v) >= 0 ? v : "system";
}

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
  return {
    centerUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ""),
    deviceName,
    port,
    hostname: LOOPBACK_HOST,
  };
}

/** relay 的客户端 base URL（复制给外部用；监听 0.0.0.0 时本机仍走回环） */
function baseUrl(cfg) {
  return `http://${LOOPBACK_HOST}:${cfg.port}`;
}

/** 主进程自己去查 /pair/status 时用的地址（监听 0.0.0.0 时走回环也能连上） */
function statusBaseUrl(cfg) {
  return `http://${isLoopbackHost(cfg.hostname) ? cfg.hostname : LOOPBACK_HOST}:${cfg.port}`;
}

// 透传给 relay 子进程的 env 白名单（按需扩展）：只放跑起来必需的系统/运行时变量，
// 其余一概不继承 —— 父进程环境里可能有用户的其他凭证（GH_TOKEN、云厂商 key 等），
// 中心专用变量（SQLITE_DATABASE_PATH / ADMIN_API_KEY / LOCAL_ADMIN_BYPASS / GATEWAY_SECRET）
// 也因此在构造阶段就不在集合里（relay 启动自检会拒绝这些）。
const RELAY_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "ComSpec",
  "LANG",
  "LC_ALL",
  "TZ",
  // Node 运行时开关与证书（企业自签 CA 场景）
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  // relay 自己读的开关（见 src/relay/main.ts：body 上限、私网上游/内网中心）
  "GATEWAY_MAX_BODY_MB",
  "ALLOW_PRIVATE_UPSTREAMS",
];

/**
 * 构造 relay 子进程 env：
 * - 只按白名单透传运行所需的最小集合（其余继承的 env 里有用户的其他凭证）
 * - 中心专用变量必须剥掉，否则 relay 的启动自检会拒绝启动
 */
function relayEnv(cfg, paths, inheritedEnv) {
  const source = inheritedEnv || process.env;
  const env = {};
  for (const name of RELAY_ENV_ALLOWLIST) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  env.CENTER_URL = cfg.centerUrl;
  env.HOSTNAME = cfg.hostname;
  env.PORT = String(cfg.port);
  env.RELAY_STATE_PATH = paths.statePath;
  env.RELAY_DEVICE_NAME = cfg.deviceName;
  env.RELAY_PAIR_PAGE = "local";
  // 内网中心（http://192.168.1.10:3000 之类）不再需要 ALLOW_PRIVATE_UPSTREAMS：
  // relay 对 CENTER_URL 自己那一台有中心例外（url-guard 的 isLocalCenterHost），
  // 这个开关只留给「内网上游/代理」——桌面壳不替用户打开，用户显式设了才透传（白名单里）。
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

module.exports = {
  DEFAULT_PORT,
  RELAY_ENV_ALLOWLIST,
  LOOPBACK_HOST,
  THEME_PREFERENCES,
  normalizeThemePreference,
  isLoopbackHost,
  normalizeConfig,
  baseUrl,
  statusBaseUrl,
  relayEnv,
  autostartDesktopEntry,
};
