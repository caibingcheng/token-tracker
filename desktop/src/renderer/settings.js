// 设置窗口的渲染逻辑：只通过 window.relayDesktop（preload）与主进程交互。
// 文案走 i18n.js 的字典；语言由主进程按「偏好（auto/en/zh）+ 系统语言」算出后跟着 state 下发。
"use strict";

const api = window.relayDesktop;
const { t } = window.RelayI18n;
const { parseYamlConfig, formatYamlConfig } = window.YamlConfig;
const $ = (id) => document.getElementById(id);

const el = {
  version: $("version"),
  runState: $("runState"),
  baseUrl: $("baseUrl"),
  pairState: $("pairState"),
  pairBox: $("pairBox"),
  pairCode: $("pairCode"),
  copyPairBtn: $("copyPairBtn"),
  fingerprint: $("fingerprint"),
  lastPlan: $("lastPlan"),
  latency: $("latency"),
  copyBtn: $("copyBtn"),
  startBtn: $("startBtn"),
  stopBtn: $("stopBtn"),
  restartBtn: $("restartBtn"),
  reauthBtn: $("reauthBtn"),
  locale: $("locale"),
  theme: $("theme"),
  centerUrl: $("centerUrl"),
  deviceName: $("deviceName"),
  port: $("port"),
  autostart: $("autostart"),
  openLogBtn: $("openLogBtn"),
  saveBtn: $("saveBtn"),
  msg: $("msg"),
  log: $("log"),
  tabUi: $("tabUi"),
  tabYaml: $("tabYaml"),
  paneUi: $("paneUi"),
  paneYaml: $("paneYaml"),
  yamlText: $("yamlText"),
  confirmOverlay: $("confirmOverlay"),
  confirmTitle: $("confirmTitle"),
  confirmBody: $("confirmBody"),
  confirmOk: $("confirmOk"),
  confirmCancel: $("confirmCancel"),
};

let filled = false;
let locale = "en";
let themePref = "system";
let activeTab = "ui";
let latestState = null;
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

/** 主题生效值：显式偏好优先，system 看系统暗色（CSS 只认 html[data-theme]） */
function applyTheme(pref) {
  themePref = pref === "light" || pref === "dark" ? pref : "system";
  const dark = themePref === "dark" || (themePref === "system" && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
}
darkQuery.addEventListener("change", () => {
  if (themePref === "system") applyTheme("system");
});

/** 静态文案（data-i18n）按当前 locale 重刷 */
function applyStaticLabels() {
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  for (const node of document.querySelectorAll("[data-i18n]")) {
    node.textContent = t(locale, node.dataset.i18n);
  }
  for (const node of document.querySelectorAll("[data-i18n-tip]")) {
    const text = t(locale, node.dataset.i18nTip);
    node.dataset.tip = text;
    node.setAttribute("aria-label", text);
  }
}

/** 主进程返回的错误带了 i18n key 就用字典，否则原样显示 */
function errorText(resOrErr) {
  const key = resOrErr && resOrErr.errorCode;
  if (typeof key === "string" && key !== "") return t(locale, key);
  return (resOrErr && (resOrErr.error || resOrErr.message)) || "Unknown error";
}

function fmtTime(ts) {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return "—";
  }
}

/** 与 relay /pair 页同一口径：有样本才列（客户感知优先），全无样本用 — */
function formatLatency(latency) {
  if (!latency) return "—";
  const parts = [];
  for (const [key, label] of [["e2e", "e2e"], ["upstream", "up"], ["plan", "plan"], ["report", "report"]]) {
    const v = latency[key];
    if (typeof v === "number") parts.push(`${label} ${Math.round(v)}ms`);
  }
  return parts.length > 0 ? parts.join(" · ") : "—";
}

function renderStatus(state) {
  el.version.textContent = `v${state.appVersion}`;
  el.runState.textContent = state.running
    ? t(locale, "state.running", { pid: state.pid })
    : state.lastExit
      ? t(locale, "state.stoppedExit", {
          code: state.lastExit.code ?? state.lastExit.signal ?? "?",
          time: fmtTime(state.lastExit.at),
        })
      : t(locale, "state.stopped");
  el.runState.className = state.running ? "ok" : "";

  el.baseUrl.textContent = state.baseUrl ?? "—";
  el.copyBtn.disabled = !state.running || !state.baseUrl;

  // 配对行只表示授权状态（已配对 / 等待授权 / 未配对 / 配对失败）；设备名已在设置表单里
  const pair = state.pair;
  if (!pair) {
    el.pairState.textContent = "—";
    el.pairState.className = "";
  } else if (pair.status === "paired") {
    el.pairState.textContent = t(locale, "pair.paired");
    el.pairState.className = "ok";
  } else if (pair.pending && pair.code) {
    el.pairState.textContent = t(locale, "pair.waiting");
    el.pairState.className = "warn";
  } else if (pair.errorDetail) {
    el.pairState.textContent = t(locale, "pair.error", { detail: pair.errorDetail });
    el.pairState.className = "error";
  } else {
    el.pairState.textContent = t(locale, "pair.unpaired");
    el.pairState.className = "";
  }
  // 配对码只在未配对（relay 的 pair.pending）时显示；配对成功/过期/失败后立即隐藏
  if (pair && pair.pending && pair.code) {
    el.pairBox.hidden = false;
    el.pairCode.textContent = pair.code;
    const tip = t(locale, "pair.waitingTip");
    el.pairCode.title = tip;
    el.pairCode.setAttribute("aria-label", pair.code + " — " + tip);
  } else {
    el.pairBox.hidden = true;
    el.pairCode.textContent = "";
  }
  el.fingerprint.textContent = pair?.fingerprint || "—";
  el.lastPlan.textContent = pair?.lastPlanOutcome ?? "—";
  el.latency.textContent = formatLatency(pair?.latency);

  // 只有内容变了才重写；本来就在底部才自动跟到底，用户上翻看旧日志时不打断
  const logText = state.logs.join("\n") || t(locale, "log.empty");
  if (el.log.textContent !== logText) {
    const atBottom = el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight < 8;
    el.log.textContent = logText;
    if (atBottom) el.log.scrollTop = el.log.scrollHeight;
  }

  el.startBtn.disabled = state.running || !state.config.centerUrl;
  el.stopBtn.disabled = !state.running;
  el.restartBtn.disabled = !state.running;
  el.reauthBtn.disabled = !state.config.centerUrl;
}

function fillForm(state) {
  el.locale.value = state.locale?.preference ?? "auto";
  el.theme.value = state.theme === "light" || state.theme === "dark" ? state.theme : "system";
  el.centerUrl.value = state.config.centerUrl ?? "";
  el.deviceName.value = state.config.deviceName ?? "";
  el.port.value = state.config.port ?? 11333;
  el.autostart.checked = state.autostart;
  filled = true;
}

let msgTimer = null;
/** 成功提示瞬态（2s 后清空），错误常驻到下一次操作 */
function setMessage(text, cls) {
  el.msg.textContent = text;
  el.msg.className = cls ?? "";
  if (msgTimer) {
    clearTimeout(msgTimer);
    msgTimer = null;
  }
  if (cls === "ok" && text) {
    msgTimer = setTimeout(() => {
      el.msg.textContent = "";
      el.msg.className = "";
      msgTimer = null;
    }, 2000);
  }
}

async function refresh() {
  let state;
  try {
    state = await api.getState();
  } catch (err) {
    setMessage(t(locale, "msg.stateError", { message: err.message }), "error");
    return;
  }
  if (state.locale && state.locale.effective && state.locale.effective !== locale) {
    locale = state.locale.effective;
    applyStaticLabels();
  }
  if (state.theme && state.theme !== themePref) applyTheme(state.theme);
  if (!filled) fillForm(state);
  latestState = state;
  renderStatus(state);
}

async function act(fn, okKey) {
  try {
    const state = await fn();
    if (state) renderStatus(state);
    if (okKey) setMessage(t(locale, okKey), "ok");
  } catch (err) {
    setMessage(errorText(err), "error");
  }
}

// ---- 确认弹窗：会打断 relay↔中心通信的操作先确认，默认焦点落在取消上 ----
let confirmResolve = null;
function confirmAction({ title, body, okLabel, danger }) {
  el.confirmTitle.textContent = title;
  el.confirmBody.textContent = body;
  el.confirmOk.textContent = okLabel;
  el.confirmOk.className = danger ? "danger" : "";
  el.confirmCancel.textContent = t(locale, "dialog.cancel");
  el.confirmOverlay.hidden = false;
  el.confirmCancel.focus();
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}
function closeConfirm(result) {
  if (el.confirmOverlay.hidden) return;
  el.confirmOverlay.hidden = true;
  const resolve = confirmResolve;
  confirmResolve = null;
  if (resolve) resolve(result);
}
el.confirmCancel.addEventListener("click", () => closeConfirm(false));
el.confirmOk.addEventListener("click", () => closeConfirm(true));
el.confirmOverlay.addEventListener("click", (event) => {
  if (event.target === el.confirmOverlay) closeConfirm(false);
});
document.addEventListener("keydown", (event) => {
  if (el.confirmOverlay.hidden) return;
  if (event.key === "Escape") closeConfirm(false);
  if (event.key === "Enter") closeConfirm(true);
});

/** 哪些连接字段真的改了（只列改了的中 / 英字段名） */
function changedConnectionFields(next, prev) {
  const fields = [];
  if (next.centerUrl !== (prev.centerUrl ?? "")) fields.push(t(locale, "field.centerUrl"));
  if (next.deviceName !== (prev.deviceName ?? "relay-desktop")) fields.push(t(locale, "field.deviceName"));
  if (next.port !== (prev.port ?? 11333)) fields.push(t(locale, "field.port"));
  return fields;
}

el.copyBtn.addEventListener("click", async () => {
  await api.copyUrl();
  setMessage(t(locale, "msg.baseUrlCopied"), "ok");
});

el.copyPairBtn.addEventListener("click", async () => {
  let res;
  try {
    res = await api.copyPairCode();
  } catch (err) {
    return setMessage(errorText(err), "error");
  }
  if (res && res.ok) setMessage(t(locale, "msg.pairCodeCopied"), "ok");
  else setMessage(t(locale, "msg.noPendingPairCode"), "error");
});

el.startBtn.addEventListener("click", () => act(() => api.start(), "msg.relayStarted"));

el.stopBtn.addEventListener("click", async () => {
  const ok = await confirmAction({
    title: t(locale, "confirm.stop.title"),
    body: t(locale, "confirm.stop.body"),
    okLabel: t(locale, "dialog.confirm"),
    danger: true,
  });
  if (ok) await act(() => api.stop(), "msg.relayStopped");
});

el.restartBtn.addEventListener("click", async () => {
  const ok = await confirmAction({
    title: t(locale, "confirm.restart.title"),
    body: t(locale, "confirm.restart.body"),
    okLabel: t(locale, "dialog.confirm"),
    danger: true,
  });
  if (ok) await act(() => api.restart(), "msg.relayRestarted");
});

el.reauthBtn.addEventListener("click", async () => {
  const ok = await confirmAction({
    title: t(locale, "confirm.reauth.title"),
    body: t(locale, "confirm.reauth.body"),
    okLabel: t(locale, "dialog.confirm"),
    danger: true,
  });
  if (ok) await act(() => api.reauth(), "msg.reauthStarted");
});

el.autostart.addEventListener("change", () => act(() => api.setAutostart(el.autostart.checked)));

el.openLogBtn.addEventListener("click", async () => {
  try {
    const res = await api.openLog();
    if (res && res.ok) return;
    setMessage(t(locale, "msg.openLogMissing"), "error");
  } catch (err) {
    setMessage(errorText(err), "error");
  }
});

// 手动切语言：立即重刷静态文案 + 用新语言重画动态状态
el.locale.addEventListener("change", async () => {
  let state;
  try {
    state = await api.setLocale(el.locale.value);
  } catch (err) {
    return setMessage(errorText(err), "error");
  }
  locale = state.locale.effective;
  applyStaticLabels();
  el.locale.value = state.locale.preference;
  renderStatus(state);
  setMessage("");
});

// 手动切主题：立即换肤，不走 config:save（不重启 relay）
el.theme.addEventListener("change", async () => {
  let state;
  try {
    state = await api.setTheme(el.theme.value);
  } catch (err) {
    return setMessage(errorText(err), "error");
  }
  applyTheme(state.theme);
  renderStatus(state);
  setMessage("");
});

async function saveFromForm() {
  const payload = {
    centerUrl: el.centerUrl.value.trim(),
    deviceName: el.deviceName.value.trim(),
    port: Number(el.port.value) || 11333,
  };
  // 连接字段没变 → 直接保存，不重启、不重连；变了且 relay 在跑 → 先确认会重启
  const fields = changedConnectionFields(payload, latestState?.config ?? {});
  if (fields.length > 0 && latestState?.running) {
    const ok = await confirmAction({
      title: t(locale, "confirm.save.title"),
      body: t(locale, "confirm.save.body", { fields: fields.join(locale === "zh" ? "、" : ", ") }),
      okLabel: t(locale, "dialog.confirm"),
      danger: false,
    });
    if (!ok) return;
  }
  const res = await api.saveConfig(payload);
  if (!res.ok) {
    setMessage(errorText(res), "error");
    return;
  }
  filled = false;
  fillForm(res.state);
  renderStatus(res.state);
  setMessage(t(locale, "msg.saved"), "ok");
}

/** YAML 保存：先本地校验 → 未出现的字段取当前已保存值（替换原则）→ 再交给主进程校验并保存 */
async function saveFromYaml() {
  const parsed = parseYamlConfig(el.yamlText.value);
  if (!parsed.ok) {
    setMessage(t(locale, parsed.error.key, parsed.error.vars), "error");
    return;
  }
  const patch = parsed.patch;
  // autostart / locale / theme 不是 config:save 的字段（各走自己的 IPC），单独处理；
  // 只有它们时不调 config:save，避免白白重启 relay
  const configPatch = { ...patch };
  delete configPatch.autostart;
  delete configPatch.locale;
  delete configPatch.theme;
  if (
    Object.keys(configPatch).length === 0 &&
    patch.autostart === undefined &&
    patch.locale === undefined &&
    patch.theme === undefined
  ) {
    setMessage(t(locale, "msg.nothingToApply"), "error");
    return;
  }
  let state = latestState;
  try {
    state = await api.getState();
  } catch {
    // 拿不到就退回上秒快照
  }
  let finalState = state;
  if (Object.keys(configPatch).length > 0) {
    const base = state.config;
    const payload = {
      centerUrl: configPatch.centerUrl !== undefined ? configPatch.centerUrl : base.centerUrl,
      deviceName: configPatch.deviceName !== undefined ? configPatch.deviceName : base.deviceName,
      port: configPatch.port !== undefined ? configPatch.port : base.port,
    };
    const fields = changedConnectionFields(payload, base);
    if (fields.length > 0 && state.running) {
      const ok = await confirmAction({
        title: t(locale, "confirm.save.title"),
        body: t(locale, "confirm.save.body", { fields: fields.join(locale === "zh" ? "、" : ", ") }),
        okLabel: t(locale, "dialog.confirm"),
        danger: false,
      });
      if (!ok) return;
    }
    const res = await api.saveConfig(payload);
    if (!res.ok) {
      setMessage(errorText(res), "error");
      return;
    }
    finalState = res.state;
  }
  if (patch.locale !== undefined) {
    try {
      await api.setLocale(patch.locale);
      finalState = await api.getState();
    } catch (err) {
      setMessage(errorText(err), "error");
      return;
    }
  }
  if (patch.theme !== undefined) {
    try {
      finalState = await api.setTheme(patch.theme);
    } catch (err) {
      setMessage(errorText(err), "error");
      return;
    }
  }
  if (patch.autostart !== undefined) {
    try {
      finalState = await api.setAutostart(patch.autostart);
    } catch (err) {
      setMessage(errorText(err), "error");
      return;
    }
  }
  if (finalState.locale && finalState.locale.effective !== locale) {
    locale = finalState.locale.effective;
    applyStaticLabels();
  }
  if (finalState.theme && finalState.theme !== themePref) applyTheme(finalState.theme);
  filled = false;
  fillForm(finalState);
  renderStatus(finalState);
  switchTab("ui");
  setMessage(t(locale, "msg.saved"), "ok");
}

function switchTab(tab) {
  activeTab = tab === "yaml" ? "yaml" : "ui";
  el.tabUi.className = activeTab === "ui" ? "tab active" : "tab";
  el.tabYaml.className = activeTab === "yaml" ? "tab active" : "tab";
  el.paneUi.hidden = activeTab !== "ui";
  el.paneYaml.hidden = activeTab !== "yaml";
  if (activeTab === "yaml") {
    const state = latestState;
    if (state) {
      el.yamlText.value = formatYamlConfig({
        centerUrl: state.config.centerUrl,
        deviceName: state.config.deviceName,
        port: state.config.port,
        locale: state.locale?.preference ?? "auto",
        theme: state.theme === "light" || state.theme === "dark" ? state.theme : "system",
        autostart: state.autostart === true,
      });
    }
  }
  setMessage("");
}

el.tabUi.addEventListener("click", () => switchTab("ui"));
el.tabYaml.addEventListener("click", () => switchTab("yaml"));

el.saveBtn.addEventListener("click", () => {
  if (activeTab === "yaml") return void saveFromYaml();
  return void saveFromForm();
});

api.onStateChanged?.(() => void refresh());
applyTheme("system");
applyStaticLabels();
void refresh();
setInterval(() => void refresh(), 2000);
