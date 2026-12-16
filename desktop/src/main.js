// Token Tracker relay 桌面外壳（Electron 主进程）：
// 托盘菜单（启停 / reauth / 复制 URL / 设置）+ 一个设置窗口 + relay 子进程管理。
// 只包 relay（不包含中心）：Windows 出 nsis，Linux 出 deb。
//
// 安全约定：
// - 虚拟 key 只在内存里，经 IPC（child.send）交给 relay，不写 env/命令行，落盘只有
//   safeStorage 密文（Windows DPAPI / Linux libsecret）；钥匙串不可用时才回退 0600 明文并在
//   UI 里显式警告。
// - relay 的 device token / X25519 私钥仍归 relay 自己写 relay.state.json（0600），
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
  safeStorage,
  shell,
} = require("electron");
const { fork } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const {
  DEFAULT_PORT,
  normalizeConfig,
  baseUrl,
  statusBaseUrl,
  relayEnv,
  autostartDesktopEntry,
  agentInstructions,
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
// 开机自启的命令行参数（app.getLoginItemSettings 必须传同一组参数才查得到）
const AUTOSTART_ARGS = app.isPackaged ? ["--hidden"] : [app.getAppPath(), "--hidden"];

let tray = null;
let win = null;
let child = null;
let lastExit = null;
let logLines = [];
let quitting = false;
let encryptionAvailable = false;
// 语言：pref 是用户偏好（auto/en/zh），locale 是生效值（en/zh）
let localePref = "auto";
let locale = "en";

/** 从 app.getLocale() + 偏好算出生效语言（app ready 后才能调 getLocale） */
function applyLocalePreference(pref) {
  localePref = normalizeLocalePreference(pref);
  locale = resolveLocale(localePref, app.getLocale());
}

// ---- 配置 ----
// 落盘形状：{ centerUrl, deviceName, port, locale, vkSealed | vk }（旧版本的 allowNonLoopback 字段忽略）
// vkSealed 是 safeStorage 密文（base64）；vk 明文只在钥匙串不可用时出现（文件 0600）。
function readRawConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE(), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function loadConfig() {
  const raw = readRawConfig();
  let vk = "";
  if (typeof raw.vkSealed === "string" && raw.vkSealed !== "") {
    try {
      if (encryptionAvailable) {
        const dec = await safeStorage.decryptStringAsync(Buffer.from(raw.vkSealed, "base64"));
        vk = dec.result;
      }
    } catch {
      vk = "";
    }
  } else if (typeof raw.vk === "string") {
    vk = raw.vk;
  }
  return {
    centerUrl: typeof raw.centerUrl === "string" ? raw.centerUrl : "",
    deviceName: typeof raw.deviceName === "string" && raw.deviceName.trim() ? raw.deviceName : "relay-desktop",
    port: Number.isInteger(raw.port) ? raw.port : DEFAULT_PORT,
    vk,
  };
}

async function saveConfig(cfg) {
  const out = {
    centerUrl: cfg.centerUrl,
    deviceName: cfg.deviceName,
    port: cfg.port,
  };
  // config:save 只写连接/凭证字段，语言偏好别丢
  const localePref = readRawConfig().locale;
  if (localePref !== undefined) out.locale = localePref;
  if (cfg.vk) {
    if (encryptionAvailable) {
      const sealed = await safeStorage.encryptStringAsync(cfg.vk);
      out.vkSealed = sealed.toString("base64");
    } else {
      out.vk = cfg.vk; // 钥匙串不可用：回退 0600 明文 + UI 警告
    }
  }
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(out, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_FILE(), 0o600);
  } catch {
    // Windows 上靠目录 ACL
  }
}

// 只读元信息（不解 vk 密文）：state:get / 托盘菜单每次轮询都跑，不应把明文 vk 拉进内存
function readMeta() {
  const raw = readRawConfig();
  return {
    centerUrl: typeof raw.centerUrl === "string" ? raw.centerUrl : "",
    deviceName: typeof raw.deviceName === "string" && raw.deviceName.trim() ? raw.deviceName : "relay-desktop",
    port: Number.isInteger(raw.port) ? raw.port : DEFAULT_PORT,
    hasVk:
      (typeof raw.vkSealed === "string" && raw.vkSealed !== "") ||
      (typeof raw.vk === "string" && raw.vk !== ""),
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

function appendLog(chunk) {
  for (const line of String(chunk).split(/\r?\n/)) {
    const text = line.replace(/\s+$/, "");
    if (!text) continue;
    logLines.push(text);
  }
  if (logLines.length > 200) logLines = logLines.slice(-200);
  try {
    const file = LOG_FILE();
    if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX_BYTES) {
      fs.renameSync(file, `${file}.old`);
    }
    fs.appendFileSync(file, String(chunk));
  } catch {
    // 日志写失败不影响 relay
  }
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
  const proc = fork(script, [], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  child = proc;
  lastExit = null;
  proc.stdout.on("data", appendLog);
  proc.stderr.on("data", appendLog);
  proc.on("error", (err) => appendLog(`[desktop] relay process error: ${err.message}`));
  proc.on("exit", (code, signal) => {
    if (child === proc) child = null;
    lastExit = { code, signal, at: Date.now() };
    void refreshTray();
  });
  // vk 经 IPC 下发（子进程 ready 前 send 会被 Node 缓冲到 channel 建立）
  if (cfg.vk) {
    proc.send({ type: "relay-config", vk: cfg.vk });
  }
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
          deviceName: pair.deviceName ?? null,
          lastPlanOutcome: pair.lastPlanOutcome ?? null,
          errorDetail: pair.errorDetail ?? null,
        }
      : null,
    lastExit,
    encryptionAvailable,
    locale: { preference: localePref, effective: locale },
    autostart: getAutostart(),
    logs: logLines.slice(-20),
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
    height: 820,
    minWidth: 520,
    minHeight: 520,
    title: "Token Tracker Relay",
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
ipcMain.handle("state:get", () => buildState());

ipcMain.handle("config:save", async (_event, payload) => {
  const previous = await loadConfig();
  // payload.vk 缺省 = 保持现有值（renderer 拿不到明文，不可能回显）
  const merged = { ...payload, vk: payload && payload.vk !== undefined ? payload.vk : previous.vk };
  let cfg;
  try {
    cfg = normalizeConfig(merged);
  } catch (err) {
    return { ok: false, error: err.message, errorCode: err.code ?? null };
  }
  const configChanged =
    previous.centerUrl !== cfg.centerUrl ||
    previous.deviceName !== cfg.deviceName ||
    previous.port !== cfg.port;
  await saveConfig(cfg);
  if (child || (configChanged && cfg.centerUrl)) {
    await restartRelay();
  } else if (cfg.centerUrl) {
    await startRelay();
  }
  void refreshTray();
  const state = await buildState();
  return { ok: true, state };
});

ipcMain.handle("relay:start", async () => {
  await startRelay();
  return buildState();
});

ipcMain.handle("relay:stop", async () => {
  await stopRelay();
  return buildState();
});

ipcMain.handle("relay:restart", async () => {
  await restartRelay();
  return buildState();
});

ipcMain.handle("relay:reauth", async () => {
  await reauth();
  return buildState();
});

ipcMain.handle("relay:copyUrl", async () => {
  await copyBaseUrl();
  return { ok: true };
});

// 「Copy For Agent」：组装好的接入说明（base url + 该填的 key）写剪贴板。
// vk 明文只在主进程内存里拼文本，不回传 renderer。
ipcMain.handle("relay:copyAgent", async () => {
  const cfg = await safeNormalizedConfig();
  if (!cfg) return { ok: false };
  clipboard.writeText(agentInstructions(cfg, locale));
  return { ok: true };
});

// 配对码只在未配对时存在：直接问 relay 的 /pair/status，不复用 renderer 手里的旧值
ipcMain.handle("relay:copyPairCode", async () => {
  const cfg = await safeNormalizedConfig();
  if (!cfg || !child) return { ok: false };
  const pair = await fetchPairStatus(cfg);
  if (!pair || typeof pair.code !== "string" || pair.code === "") return { ok: false };
  clipboard.writeText(pair.code);
  return { ok: true };
});

ipcMain.handle("autostart:set", async (_event, enabled) => {
  setAutostart(enabled === true);
  return buildState();
});

// 语言偏好单独一个 IPC：不带重启 relay 的副作用（config:save 会启动/重启子进程）
ipcMain.handle("locale:set", async (_event, pref) => {
  applyLocalePreference(pref);
  const raw = readRawConfig();
  raw.locale = localePref;
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(raw, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_FILE(), 0o600);
  } catch {
    // Windows 上靠目录 ACL
  }
  void refreshTray();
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
    try {
      encryptionAvailable = await safeStorage.isAsyncEncryptionAvailable();
    } catch {
      encryptionAvailable = false;
    }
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
