// Token Tracker relay 桌面外壳（Electron 主进程）：
// 托盘菜单（启停 / reauth / 复制 URL / 设置）+ 一个设置窗口 + relay 子进程管理。
// 只包 relay（不包含中心）：Windows 出 nsis，Linux 出 deb。
//
// 安全约定：
// - 桌面壳不持有虚拟 key：不落盘、不进 env/命令行，也不注入子进程；客户端自己带中心建的 key。
// - relay 的 device token / X25519 私钥归 relay 自己写 relay.state.json（0600），
//   目录在 Electron userData 下（Windows %APPDATA% 按用户 ACL 隔离）。
"use strict";

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  clipboard,
  dialog,
  shell,
  nativeTheme,
} = require("electron");
const { fork } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const {
  DEFAULT_PORT,
  normalizeThemePreference,
  normalizeConfig,
  baseUrl,
  statusBaseUrl,
  relayEnv,
  autostartDesktopEntry,
} = require("./core");
const {
  normalizeLocalePreference,
  resolveLocale,
  t,
} = require("./renderer/i18n");

const CONFIG_FILE = () => path.join(app.getPath("userData"), "config.json");
const STATE_FILE = () => path.join(app.getPath("userData"), "relay.state.json");
const LOG_FILE = () => path.join(app.getPath("userData"), "relay.log");
const AUTOSTART_FILE = () => path.join(app.getPath("home"), ".config", "autostart", "token-tracker-relay.desktop");
const LOG_MAX_BYTES = 1024 * 1024;
// relay.log + .1 + .2 共 3 份（每份 1MB）
const LOG_KEEP_FILES = 3;
const LOG_UI_LINES = 100;
const LOG_BUFFER_LINES = 500;
// 开机自启的命令行参数（app.getLoginItemSettings 必须传同一组参数才查得到）
const AUTOSTART_ARGS = app.isPackaged ? ["--hidden"] : [app.getAppPath(), "--hidden"];

let tray = null;
let win = null;
let child = null;
let lastExit = null;
let logLines = [];
let quitting = false;
// 语言：pref 是用户偏好（auto/en/zh），locale 是生效值（en/zh）
let localePref = "auto";
let locale = "en";

/** 从 app.getLocale() + 偏好算出生效语言（app ready 后才能调 getLocale） */
function applyLocalePreference(pref) {
  localePref = normalizeLocalePreference(pref);
  locale = resolveLocale(localePref, app.getLocale());
}

// ---- 配置 ----
// 落盘形状：{ centerUrl, deviceName, port, locale }（旧字段 allowNonLoopback / vk / vkSealed 忽略）
function readRawConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE(), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeRawConfig(raw) {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(raw, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_FILE(), 0o600);
  } catch {
    // Windows 上靠目录 ACL
  }
}

// 旧版本可能在 config.json 存过虚拟 key（vkSealed / vk）：功能已移除，启动时抹掉
function purgeLegacyVkFields() {
  const raw = readRawConfig();
  if (raw.vk === undefined && raw.vkSealed === undefined) return;
  delete raw.vk;
  delete raw.vkSealed;
  writeRawConfig(raw);
}

function loadConfig() {
  const raw = readRawConfig();
  return {
    centerUrl: typeof raw.centerUrl === "string" ? raw.centerUrl : "",
    deviceName: typeof raw.deviceName === "string" && raw.deviceName.trim() ? raw.deviceName : "relay-desktop",
    port: Number.isInteger(raw.port) ? raw.port : DEFAULT_PORT,
  };
}

function saveConfig(cfg) {
  // config:save 只写连接字段，语言/主题偏好别丢
  const raw = readRawConfig();
  writeRawConfig({
    centerUrl: cfg.centerUrl,
    deviceName: cfg.deviceName,
    port: cfg.port,
    ...(raw.locale !== undefined ? { locale: raw.locale } : {}),
    ...(raw.theme !== undefined ? { theme: raw.theme } : {}),
  });
}

// 窗口底色：按主题偏好解析（system 跟随系统暗色），避免加载前闪一帧白/黑
function resolveWindowBackground() {
  const pref = normalizeThemePreference(readRawConfig().theme);
  const dark = pref === "dark" || (pref === "system" && nativeTheme.shouldUseDarkColors);
  return dark ? "#111827" : "#f9fafb";
}

// 只读元信息：state:get / 托盘菜单每次轮询都跑
function readMeta() {
  const raw = readRawConfig();
  return {
    centerUrl: typeof raw.centerUrl === "string" ? raw.centerUrl : "",
    deviceName: typeof raw.deviceName === "string" && raw.deviceName.trim() ? raw.deviceName : "relay-desktop",
    port: Number.isInteger(raw.port) ? raw.port : DEFAULT_PORT,
  };
}

async function safeNormalizedConfig() {
  const raw = await loadConfig();
  if (!raw.centerUrl) return null;
  try {
    return normalizeConfig(raw);
  } catch {
    return null;
  }
}

// ---- relay 子进程 ----
function relayScriptPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "relay.js")
    : path.join(__dirname, "..", "..", "build", "relay.js");
}

// stdout/stderr 分块到达，可能半行；未闭合的部分留给下一个 chunk
let logPending = "";

/** 超限时把 relay.log → .1 → .2 依次滚动，保留 LOG_KEEP_FILES 份 */
function rotateLogIfNeeded(file) {
  if (!fs.existsSync(file) || fs.statSync(file).size <= LOG_MAX_BYTES) return;
  for (let i = LOG_KEEP_FILES - 1; i >= 1; i--) {
    const src = i === 1 ? file : `${file}.${i - 1}`;
    const dst = `${file}.${i}`;
    if (!fs.existsSync(src)) continue;
    if (fs.existsSync(dst)) fs.unlinkSync(dst);
    fs.renameSync(src, dst);
  }
}

/** 日志文件收紧到 0600（含轮转出来的历史文件）：里面会落 relay 打印的配对码与设备名 */
function hardenLogFilePerms() {
  if (process.platform === "win32") return; // Windows 靠 %APPDATA% 用户 ACL
  for (let i = 0; i < LOG_KEEP_FILES; i++) {
    const file = i === 0 ? LOG_FILE() : `${LOG_FILE()}.${i}`;
    try {
      if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    } catch {
      // 权限改不了不影响运行
    }
  }
}

/** 每行加 [HH:MM:SS] 前缀后进内存环 + 落盘（relay 自己不打时间戳） */
function appendLog(chunk) {
  const stamp = new Date().toTimeString().slice(0, 8);
  const parts = (logPending + String(chunk)).split(/\r?\n/);
  logPending = parts.pop() ?? "";
  for (const part of parts) {
    const text = part.replace(/\s+$/, "");
    if (!text) continue;
    const line = `[${stamp}] ${text}`;
    logLines.push(line);
    try {
      const file = LOG_FILE();
      rotateLogIfNeeded(file);
      // mode 只对新建文件生效（老文件由 hardenLogFilePerms 在启动时收紧）
      fs.appendFileSync(file, line + "\n", { mode: 0o600 });
    } catch {
      // 日志写失败不影响 relay
    }
  }
  if (logLines.length > LOG_BUFFER_LINES) logLines = logLines.slice(-LOG_BUFFER_LINES);
}

async function startRelay() {
  if (child) return;
  const cfg = await safeNormalizedConfig();
  if (!cfg) {
    showSettings();
    return;
  }
  const script = relayScriptPath();
  if (!fs.existsSync(script)) {
    dialog.showErrorBox(
      t(locale, "dialog.relayMissingTitle"),
      t(locale, "dialog.relayMissingDetail", { script })
    );
    return;
  }
  const env = relayEnv(cfg, { statePath: STATE_FILE() }, process.env);
  appendLog("[desktop] starting relay\n");
  const proc = fork(script, [], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  child = proc;
  lastExit = null;
  appendLog(`[desktop] relay started (pid ${proc.pid})\n`);
  proc.stdout.on("data", appendLog);
  proc.stderr.on("data", appendLog);
  proc.on("error", (err) => appendLog(`[desktop] relay process error: ${err.message}\n`));
  proc.on("exit", (code, signal) => {
    if (child === proc) child = null;
    lastExit = { code, signal, at: Date.now() };
    appendLog(
      `[desktop] relay exited (code ${code ?? "-"}, signal ${signal ?? "-"})\n`
    );
    void refreshTray();
  });
  void refreshTray();
}

function stopRelay() {
  return new Promise((resolve) => {
    const proc = child;
    if (!proc) {
      resolve();
      return;
    }
    child = null;
    appendLog("[desktop] stopping relay\n");
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    proc.once("exit", finish);
    try {
      // Windows 上 proc.kill("SIGTERM") 是 TerminateProcess（硬杀），先请 relay 自己关服务器
      proc.send({ type: "relay-shutdown" });
    } catch {
      // 子进程还没 IPC channel 时走下面的硬杀
    }
    const timer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        appendLog("[desktop] relay did not exit in 3s, killing\n");
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }
      finish();
    }, 3000);
    timer.unref?.();
    void refreshTray();
  });
}

async function restartRelay() {
  await stopRelay();
  await startRelay();
}

/** reauth：清掉 relay.state.json 里的 device token 后重启（fingerprint/私钥保留，中心按 reauth 复用设备行） */
async function reauth() {
  const file = STATE_FILE();
  try {
    if (fs.existsSync(file)) {
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      state.deviceToken = null;
      state.pairedAt = null;
      fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // ignore
      }
    }
  } catch (err) {
    dialog.showErrorBox(
      t(locale, "dialog.reauthFailedTitle"),
      t(locale, "dialog.reauthFailedDetail", { file, message: err.message })
    );
    return;
  }
  appendLog("[desktop] reauth: cleared device token\n");
  if (child) await restartRelay();
  else await startRelay();
  if (win && !win.isDestroyed()) win.webContents.send("state:changed");
}

async function copyBaseUrl() {
  const cfg = await safeNormalizedConfig();
  if (!cfg) return;
  clipboard.writeText(baseUrl(cfg));
}

async function openPairPage() {
  const cfg = await safeNormalizedConfig();
  if (!cfg) return;
  void shell.openExternal(`${baseUrl(cfg)}/pair`);
}

// ---- 开机自启 ----
function getAutostart() {
  if (process.platform === "linux") return fs.existsSync(AUTOSTART_FILE());
  if (process.platform === "win32") {
    // Windows 必须传与 setLoginItemSettings 同一组 {path, args}，否则永远查回 false
    return app.getLoginItemSettings({ path: process.execPath, args: AUTOSTART_ARGS }).openAtLogin;
  }
  return false;
}

function setAutostart(enabled) {
  if (process.platform === "linux") {
    const file = AUTOSTART_FILE();
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, autostartDesktopEntry(process.execPath, AUTOSTART_ARGS));
    } else if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } else if (process.platform === "win32") {
    app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: AUTOSTART_ARGS });
  }
}

// ---- 状态快照（renderer / 托盘共用） ----
function fetchPairStatus(cfg, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get(`${statusBaseUrl(cfg)}/pair/status`, { timeout: timeoutMs }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        if (res.statusCode !== 200) return resolve(null);
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

async function buildState() {
  const meta = readMeta();
  const cfg = await safeNormalizedConfig();
  const pair = child && cfg ? await fetchPairStatus(cfg) : null;
  return {
    config: meta,
    running: child !== null,
    pid: child?.pid ?? null,
    baseUrl: cfg ? baseUrl(cfg) : null,
    pair: pair
      ? {
          status: pair.status ?? null,
          // pending 是 relay 对「未配对且有 code」的权威判定；code 已用完（paired/expired）时为 false
          pending: pair.pending === true,
          code: pair.code ?? null,
          fingerprint: pair.fingerprint ?? null,
          lastPlanOutcome: pair.lastPlanOutcome ?? null,
          errorDetail: pair.errorDetail ?? null,
          latency: pair.latency ?? null,
          build: pair.build ?? null,
        }
      : null,
    lastExit,
    locale: { preference: localePref, effective: locale },
    theme: normalizeThemePreference(readRawConfig().theme),
    autostart: getAutostart(),
    logs: logLines.slice(-LOG_UI_LINES),
    appVersion: app.getVersion(),
  };
}

// ---- 托盘 ----
async function refreshTray() {
  if (!tray) return;
  const raw = readMeta();
  const running = child !== null;
  const status = running
    ? t(locale, "tray.statusRunning", { port: raw.port ?? DEFAULT_PORT })
    : lastExit
      ? t(locale, "tray.statusStoppedExit", { code: lastExit.code ?? lastExit.signal ?? "?" })
      : t(locale, "tray.statusStopped");
  const template = [
    { label: status, enabled: false },
    { type: "separator" },
    { label: t(locale, "tray.copyBaseUrl"), enabled: running && !!raw.centerUrl, click: () => void copyBaseUrl() },
    { label: t(locale, "tray.openPair"), enabled: running && !!raw.centerUrl, click: () => void openPairPage() },
    { label: t(locale, "tray.reauth"), enabled: !!raw.centerUrl, click: () => void reauth() },
    { type: "separator" },
    running
      ? { label: t(locale, "tray.stop"), click: () => void stopRelay() }
      : { label: t(locale, "tray.start"), enabled: !!raw.centerUrl, click: () => void startRelay() },
    { label: t(locale, "tray.settings"), click: showSettings },
    { type: "separator" },
    {
      label: t(locale, "tray.quit"),
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
  tray.setToolTip(`Token Tracker Relay — ${status}`);}

function trayIconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "icon.png")
    : path.join(__dirname, "..", "assets", "icon.png");
}

function createTray() {
  const image = nativeImage.createFromPath(trayIconPath()).resize({ width: 16, height: 16 });
  tray = new Tray(image);
  tray.on("click", () => {
    if (win && !win.isDestroyed() && win.isVisible()) win.hide();
    else showSettings();
  });
  void refreshTray();
}

// ---- 窗口 ----
function showSettings() {
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 760,
    height: 720,
    minWidth: 520,
    minHeight: 420,
    title: "Token Tracker Relay",
    backgroundColor: resolveWindowBackground(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, "renderer", "settings.html"));
  win.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    win = null;
  });
}

// ---- IPC ----
// 只接受设置窗口自己的 webContents：将来若多开窗口或加载非本地页面，
// 别处 webContents 调不动这些 handler（config:save / relay:reauth 都是高权操作）
function handleIpc(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!win || win.isDestroyed() || event.sender.id !== win.webContents.id) {
      throw new Error(`rejected IPC from untrusted sender on ${channel}`);
    }
    return fn(event, ...args);
  });
}

handleIpc("state:get", () => buildState());

handleIpc("config:save", async (_event, payload) => {
  const previous = await loadConfig();
  let cfg;
  try {
    cfg = normalizeConfig(payload);
  } catch (err) {
    return { ok: false, error: err.message, errorCode: err.code ?? null };
  }
  const changedFields = [];
  if (previous.centerUrl !== cfg.centerUrl) changedFields.push("centerUrl");
  if (previous.deviceName !== cfg.deviceName) changedFields.push("deviceName");
  if (previous.port !== cfg.port) changedFields.push("port");
  const configChanged = changedFields.length > 0;
  await saveConfig(cfg);
  appendLog(
    configChanged
      ? `[desktop] config saved (changed: ${changedFields.join(", ")}, relay ${child ? "restarting" : cfg.centerUrl ? "starting" : "not started"})\n`
      : "[desktop] config saved (no changes)\n"
  );
  // 只有连接字段真的变了才重启 relay；什么都没改再点保存是 no-op（不会踢掉在途请求 / 重连）
  if (configChanged) {
    if (child) await restartRelay();
    else if (cfg.centerUrl) await startRelay();
  } else if (!child && cfg.centerUrl) {
    await startRelay();
  }
  void refreshTray();
  const state = await buildState();
  return { ok: true, state };
});

handleIpc("relay:start", async () => {
  await startRelay();
  return buildState();
});

handleIpc("relay:stop", async () => {
  await stopRelay();
  return buildState();
});

handleIpc("relay:restart", async () => {
  await restartRelay();
  return buildState();
});

handleIpc("relay:reauth", async () => {
  await reauth();
  return buildState();
});

handleIpc("relay:copyUrl", async () => {
  await copyBaseUrl();
  return { ok: true };
});

// 配对码只在未配对时存在：直接问 relay 的 /pair/status，不复用 renderer 手里的旧值
handleIpc("relay:copyPairCode", async () => {
  const cfg = await safeNormalizedConfig();
  if (!cfg || !child) return { ok: false };
  const pair = await fetchPairStatus(cfg);
  if (!pair || typeof pair.code !== "string" || pair.code === "") return { ok: false };
  clipboard.writeText(pair.code);
  return { ok: true };
});

// 「打开日志文件」：交给系统默认编辑器
handleIpc("relay:openLog", async () => {
  const file = LOG_FILE();
  if (!fs.existsSync(file)) return { ok: false };
  const err = await shell.openPath(file);
  return err ? { ok: false, error: err } : { ok: true };
});

handleIpc("autostart:set", async (_event, enabled) => {
  setAutostart(enabled === true);
  return buildState();
});

// 语言偏好单独一个 IPC：不带重启 relay 的副作用（config:save 会启动/重启子进程）
handleIpc("locale:set", async (_event, pref) => {
  applyLocalePreference(pref);
  const raw = readRawConfig();
  raw.locale = localePref;
  writeRawConfig(raw);
  void refreshTray();
  return buildState();
});

// 主题偏好（system / light / dark）：同样不走 config:save，避免白白重启 relay
handleIpc("theme:set", async (_event, pref) => {
  const raw = readRawConfig();
  raw.theme = normalizeThemePreference(pref);
  writeRawConfig(raw);
  return buildState();
});

// ---- 生命周期 ----
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => showSettings());
  app.on("before-quit", () => {
    quitting = true;
    if (child) {
      try {
        child.send({ type: "relay-shutdown" });
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  });
  app.whenReady().then(async () => {
    purgeLegacyVkFields();
    hardenLogFilePerms();
    createTray();
    const meta = readMeta();
    applyLocalePreference(readRawConfig().locale);
    void refreshTray();
    if (meta.centerUrl) await startRelay();
    const hidden = process.argv.includes("--hidden");
    if (!hidden || !meta.centerUrl) showSettings();
  });
  app.on("window-all-closed", () => {
    // 托盘常驻：关窗不退出（window 的 close 已被 preventDefault 隐藏）
  });
}
