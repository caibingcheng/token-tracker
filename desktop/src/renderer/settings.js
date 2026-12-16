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
  lastPlan: $("lastPlan"),
  copyBtn: $("copyBtn"),
  copyAgentBtn: $("copyAgentBtn"),
  startBtn: $("startBtn"),
  stopBtn: $("stopBtn"),
  restartBtn: $("restartBtn"),
  reauthBtn: $("reauthBtn"),
  locale: $("locale"),
  centerUrl: $("centerUrl"),
  deviceName: $("deviceName"),
  port: $("port"),
  vk: $("vk"),
  vkHint: $("vkHint"),
  clearVkBtn: $("clearVkBtn"),
  autostart: $("autostart"),
  saveBtn: $("saveBtn"),
  msg: $("msg"),
  log: $("log"),
  tabUi: $("tabUi"),
  tabYaml: $("tabYaml"),
  paneUi: $("paneUi"),
  paneYaml: $("paneYaml"),
  yamlText: $("yamlText"),
};

let filled = false;
let locale = "en";
let activeTab = "ui";
let latestState = null;

/** 静态文案（data-i18n）按当前 locale 重刷 */
function applyStaticLabels() {
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  for (const node of document.querySelectorAll("[data-i18n]")) {
    node.textContent = t(locale, node.dataset.i18n);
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
  el.copyAgentBtn.disabled = !state.running || !state.baseUrl;

  const pair = state.pair;
  if (pair && pair.status === "paired") {
    el.pairState.textContent = pair.deviceName
      ? t(locale, "pair.pairedAs", { name: pair.deviceName })
      : t(locale, "pair.paired");
    el.pairState.className = "ok";
  } else if (pair && pair.pending && pair.code) {
    el.pairState.textContent = t(locale, "pair.waiting");
    el.pairState.className = "warn";
  } else if (pair && pair.errorDetail) {
    el.pairState.textContent = t(locale, "pair.error", { detail: pair.errorDetail });
    el.pairState.className = "error";
  } else {
    el.pairState.textContent = state.running ? t(locale, "pair.starting") : "—";
    el.pairState.className = "";
  }
  // 配对码只在未配对（relay 的 pair.pending）时显示；配对成功/过期/失败后立即隐藏
  if (pair && pair.pending && pair.code) {
    el.pairBox.hidden = false;
    el.pairCode.textContent = pair.code;
  } else {
    el.pairBox.hidden = true;
    el.pairCode.textContent = "";
  }
  el.lastPlan.textContent = pair?.lastPlanOutcome ?? "—";

  el.log.textContent = state.logs.join("\n") || "(no output yet)";
  el.log.scrollTop = el.log.scrollHeight;

  el.startBtn.disabled = state.running || !state.config.centerUrl;
  el.stopBtn.disabled = !state.running;
  el.restartBtn.disabled = !state.running;
  el.reauthBtn.disabled = !state.config.centerUrl;

  // 加密提示：钥匙串不可用时 vk 落 0600 明文
  if (state.config.hasVk) {
    el.vkHint.textContent = state.encryptionAvailable
      ? t(locale, "hint.vkEncrypted")
      : t(locale, "hint.vkPlaintext");
    el.vkHint.className = state.encryptionAvailable ? "hint" : "hint warn";
  } else {
    el.vkHint.textContent = t(locale, "hint.vkNone");
    el.vkHint.className = "hint";
  }
  el.vk.placeholder = state.config.hasVk
    ? t(locale, "ph.vkConfigured")
    : t(locale, "ph.vkNotConfigured");
}

function fillForm(state) {
  el.locale.value = state.locale?.preference ?? "auto";
  el.centerUrl.value = state.config.centerUrl ?? "";
  el.deviceName.value = state.config.deviceName ?? "";
  el.port.value = state.config.port ?? 11333;
  el.autostart.checked = state.autostart;
  filled = true;
}

function setMessage(text, cls) {
  el.msg.textContent = text;
  el.msg.className = cls ?? "";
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

el.copyBtn.addEventListener("click", async () => {
  await api.copyUrl();
  setMessage(t(locale, "msg.baseUrlCopied"), "ok");
});

el.copyAgentBtn.addEventListener("click", async () => {
  let res;
  try {
    res = await api.copyAgent();
  } catch (err) {
    return setMessage(errorText(err), "error");
  }
  if (res && res.ok) setMessage(t(locale, "msg.agentCopied"), "ok");
  else setMessage(t(locale, "msg.noBaseUrl"), "error");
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
el.stopBtn.addEventListener("click", () => act(() => api.stop(), "msg.relayStopped"));
el.restartBtn.addEventListener("click", () => act(() => api.restart(), "msg.relayRestarted"));
el.reauthBtn.addEventListener("click", () => act(() => api.reauth(), "msg.reauthStarted"));

el.autostart.addEventListener("change", () => act(() => api.setAutostart(el.autostart.checked)));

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

el.clearVkBtn.addEventListener("click", async () => {
  const res = await api.saveConfig({
    centerUrl: el.centerUrl.value,
    deviceName: el.deviceName.value,
    port: Number(el.port.value) || 11333,
    vk: "",
  });
  if (!res.ok) return setMessage(errorText(res), "error");
  el.vk.value = "";
  renderStatus(res.state);
  setMessage(t(locale, "msg.vkCleared"), "ok");
});

async function saveFromForm() {
  const payload = {
    centerUrl: el.centerUrl.value.trim(),
    deviceName: el.deviceName.value.trim(),
    port: Number(el.port.value) || 11333,
  };
  // 留空 = 不改动已配置的 vk（renderer 拿不到明文，不能回显）
  if (el.vk.value.trim() !== "") payload.vk = el.vk.value.trim();
  const res = await api.saveConfig(payload);
  if (!res.ok) {
    setMessage(errorText(res), "error");
    return;
  }
  filled = false;
  el.vk.value = "";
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
  // autostart 不是 config.json 字段（走 app.setLoginItemSettings / autostart 文件），单独处理；
  // 只有它一个字段时不调 config:save，避免白白重启 relay
  const configPatch = { ...patch };
  delete configPatch.autostart;
  if (Object.keys(configPatch).length === 0 && patch.autostart === undefined) {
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
    // 只在 YAML 里出现过 vk 才改（空值 = 清空）
    if (configPatch.vk !== undefined) payload.vk = configPatch.vk;
    const res = await api.saveConfig(payload);
    if (!res.ok) {
      setMessage(errorText(res), "error");
      return;
    }
    finalState = res.state;
  }
  if (configPatch.locale !== undefined) {
    try {
      await api.setLocale(configPatch.locale);
      finalState = await api.getState();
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
  filled = false;
  el.vk.value = "";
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
    // 用当前已保存配置生成模板（vk 明文不回显，要改自己填）
    const state = latestState;
    if (state) {
      el.yamlText.value = formatYamlConfig({
        centerUrl: state.config.centerUrl,
        deviceName: state.config.deviceName,
        port: state.config.port,
        locale: state.locale?.preference ?? "auto",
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
applyStaticLabels();
void refresh();
setInterval(() => void refresh(), 2000);
