// 桌面壳文案字典（UMD：主进程 require("./renderer/i18n")，renderer 用 <script src="i18n.js">）。
// 语言偏好：auto（跟系统 app.getLocale()）/ en / zh。没有第三方依赖，纯逻辑可 node --test。
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.RelayI18n = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MESSAGES = {
    en: {
      "row.state": "State",
      "row.baseUrl": "Base URL",
      "row.pairing": "Pairing",
      "row.lastPlan": "Last plan",
      "btn.copy": "Copy",
      "btn.copyAgent": "Copy For Agent",
      "btn.copyCode": "Copy code",
      "btn.start": "Start",
      "btn.stop": "Stop",
      "btn.restart": "Restart",
      "btn.reauth": "Reauth (re-pair)",
      "btn.save": "Save",
      "btn.clearVk": "Clear stored virtual key",
      "h2.settings": "Settings",
      "tab.ui": "Form",
      "tab.yaml": "YAML",
      "hint.yaml":
        "YAML replaces only the fields it contains; omitted fields keep their current value. Fields: centerUrl, deviceName, port, vk, locale, autostart.",
      "h2.log": "Relay log",
      "field.centerUrl": "Center URL",
      "field.deviceName": "Device name",
      "field.port": "Port",
      "field.vk": "Virtual key (optional)",
      "field.autostart": "Start on login",
      "field.locale": "Language",
      "hint.centerUrl":
        "Plain http is allowed for loopback/LAN centers (http://192.168.x.x:3000, localhost, *.local). Public hosts must use https.",
      "hint.vkEncrypted":
        "Virtual key is stored encrypted via the OS keychain (safeStorage). Leave blank to keep it.",
      "hint.vkPlaintext": "⚠ No OS keychain available — virtual key is stored as a 0600 plaintext file on disk.",
      "hint.vkNone": "No virtual key configured. Clients must bring their own key.",
      "ph.vkConfigured": "configured — leave blank to keep",
      "ph.vkNotConfigured": "not configured",
      "option.auto": "Follow system",
      "state.running": "running (pid {pid})",
      "state.stoppedExit": "stopped (exit {code} at {time})",
      "state.stopped": "stopped",
      "pair.pairedAs": 'paired as "{name}"',
      "pair.paired": "paired",
      "pair.waiting": "waiting for authorization — enter this code in Admin → Devices on the center",
      "pair.error": "pairing error: {detail}",
      "pair.starting": "starting…",
      "msg.stateError": "state error: {message}",
      "msg.baseUrlCopied": "Base URL copied",
      "msg.pairCodeCopied": "Pair code copied",
      "msg.noPendingPairCode": "No pending pair code",
      "msg.relayStarted": "Relay started",
      "msg.relayStopped": "Relay stopped",
      "msg.relayRestarted": "Relay restarted",
      "msg.reauthStarted": "Reauth started — authorize the new code on the center",
      "msg.vkCleared": "Virtual key cleared",
      "msg.agentCopied": "Agent setup copied (includes the base URL and key)",
      "msg.noBaseUrl": "Save a center URL first",
      "msg.saved": "Saved",
      "err.centerUrlRequired": "Center URL is required",
      "err.centerUrlInvalid": "Center URL is not a valid URL",
      "err.centerUrlScheme": "Center URL must start with http:// or https://",
      "err.port": "Port must be an integer between 1 and 65535",
      "err.yaml.syntax": "Invalid YAML on line {line}: {text}",
      "err.yaml.unknownKey": "Unknown field: {key} (allowed: centerUrl, deviceName, port, vk, locale, autostart)",
      "err.yaml.badLocale": "locale must be auto, en or zh (got {value})",
      "err.yaml.badBoolean": "autostart must be true or false (got {value})",
      "msg.nothingToApply": "Nothing to apply — the YAML has no fields",
      "tray.statusRunning": "Status: running :{port}",
      "tray.statusStoppedExit": "Status: stopped (exit {code})",
      "tray.statusStopped": "Status: stopped",
      "tray.copyBaseUrl": "Copy Base URL",
      "tray.openPair": "Open /pair",
      "tray.reauth": "Reauth (re-pair)",
      "tray.stop": "Stop relay",
      "tray.start": "Start relay",
      "tray.settings": "Settings…",
      "tray.quit": "Quit",
      "dialog.relayMissingTitle": "relay bundle missing",
      "dialog.relayMissingDetail":
        'Cannot find {script}.\nRun "npm run build" in the repo (or "npm run dist" inside desktop/).',
      "dialog.reauthFailedTitle": "Reauth failed",
      "dialog.reauthFailedDetail": "Cannot reset {file}: {message}",
      "agent.header": "Token Tracker Relay — BYOK setup (replace only the base URL and key):",
      "agent.baseUrlOpenAI": "Base URL (OpenAI-compatible): {url}/v1",
      "agent.baseUrlRoot": "Base URL (Anthropic / Gemini): {url}",
      "agent.keyConfigured": "API key: {key}",
      "agent.keyNone": "API key: your own virtual key created on the center (Admin → Virtual Keys)",
      "agent.modelsTitle": "1. List models (should return a JSON `data` array):",
      "agent.modelsCmd": 'curl -s {url}/v1/models -H "Authorization: Bearer {key}"',
      "agent.chatTitle":
        "2. Send ONE test request (pick any single model from step 1 and replace <model>):",
      "agent.chatCmd":
        'curl -s {url}/v1/chat/completions -H "Authorization: Bearer {key}" -H "content-type: application/json" -d \'{"model":"<model>","messages":[{"role":"user","content":"ping"}],"max_tokens":8}\'',
      "agent.checkNote":
        "Both steps must return normal JSON (not 401/404) — then the setup is correct.",
    },
    zh: {
      "row.state": "状态",
      "row.baseUrl": "Base URL",
      "row.pairing": "配对",
      "row.lastPlan": "上一次 plan 结果",
      "btn.copy": "复制",
      "btn.copyAgent": "复制给 Agent",
      "btn.copyCode": "复制配对码",
      "btn.start": "启动",
      "btn.stop": "停止",
      "btn.restart": "重启",
      "btn.reauth": "重新配对（Reauth）",
      "btn.save": "保存",
      "btn.clearVk": "清除已保存的虚拟 key",
      "h2.settings": "设置",
      "tab.ui": "界面配置",
      "tab.yaml": "YAML",
      "hint.yaml":
        "YAML 是替换原则：只写要改的字段，没写的保持现状。可写字段：centerUrl、deviceName、port、vk、locale、autostart。",
      "h2.log": "relay 日志",
      "field.centerUrl": "中心地址",
      "field.deviceName": "设备名",
      "field.port": "端口",
      "field.vk": "虚拟 key（可选）",
      "field.autostart": "开机自启",
      "field.locale": "语言",
      "hint.centerUrl":
        "本机/内网中心（http://192.168.x.x:3000、localhost、*.local）允许明文 http；公网地址必须用 https。",
      "hint.vkEncrypted": "虚拟 key 用系统钥匙串（safeStorage）加密保存，留空表示保持不变。",
      "hint.vkPlaintext": "⚠ 当前系统没有钥匙串，虚拟 key 以 0600 明文文件存在磁盘上。",
      "hint.vkNone": "未配置虚拟 key，客户端必须自带 key。",
      "ph.vkConfigured": "已配置 — 留空保持不变",
      "ph.vkNotConfigured": "未配置",
      "option.auto": "跟随系统",
      "state.running": "运行中（pid {pid}）",
      "state.stoppedExit": "已停止（退出码 {code}，{time}）",
      "state.stopped": "已停止",
      "pair.pairedAs": "已配对：\"{name}\"",
      "pair.paired": "已配对",
      "pair.waiting": "等待授权 — 在中心的 Admin → Devices 输入这个配对码",
      "pair.error": "配对失败：{detail}",
      "pair.starting": "启动中…",
      "msg.stateError": "读取状态失败：{message}",
      "msg.baseUrlCopied": "已复制 Base URL",
      "msg.pairCodeCopied": "已复制配对码",
      "msg.noPendingPairCode": "当前没有待授权的配对码",
      "msg.relayStarted": "relay 已启动",
      "msg.relayStopped": "relay 已停止",
      "msg.relayRestarted": "relay 已重启",
      "msg.reauthStarted": "已开始重新配对 — 在中心授权新的配对码",
      "msg.vkCleared": "虚拟 key 已清除",
      "msg.agentCopied": "已复制 Agent 接入信息（含 Base URL 和 key）",
      "msg.noBaseUrl": "先填写并保存中心地址",
      "msg.saved": "已保存",
      "err.centerUrlRequired": "必须填写中心地址",
      "err.centerUrlInvalid": "中心地址不是合法 URL",
      "err.centerUrlScheme": "中心地址必须以 http:// 或 https:// 开头",
      "err.port": "端口必须是 1–65535 的整数",
      "err.yaml.syntax": "第 {line} 行不是合法的 YAML 键值：{text}",
      "err.yaml.unknownKey": "未知字段：{key}（可写：centerUrl、deviceName、port、vk、locale、autostart）",
      "err.yaml.badLocale": "locale 只能是 auto、en 或 zh（当前：{value}）",
      "err.yaml.badBoolean": "autostart 只能是 true 或 false（当前：{value}）",
      "msg.nothingToApply": "YAML 里没有任何字段，没有可应用的修改",
      "tray.statusRunning": "状态：运行中 :{port}",
      "tray.statusStoppedExit": "状态：已停止（退出码 {code}）",
      "tray.statusStopped": "状态：已停止",
      "tray.copyBaseUrl": "复制 Base URL",
      "tray.openPair": "打开 /pair",
      "tray.reauth": "重新配对（Reauth）",
      "tray.stop": "停止 relay",
      "tray.start": "启动 relay",
      "tray.settings": "设置…",
      "tray.quit": "退出",
      "dialog.relayMissingTitle": "缺少 relay bundle",
      "dialog.relayMissingDetail": "找不到 {script}。\n先在仓库里跑 \"npm run build\"（或在 desktop/ 里跑 \"npm run dist\"）。",
      "dialog.reauthFailedTitle": "重新配对失败",
      "dialog.reauthFailedDetail": "无法重置 {file}：{message}",
      "agent.header": "Token Tracker Relay — BYOK 配置（只换 Base URL 和 key，其余保持你 agent 的现有设置）：",
      "agent.baseUrlOpenAI": "Base URL（OpenAI 兼容）：{url}/v1",
      "agent.baseUrlRoot": "Base URL（Anthropic / Gemini）：{url}",
      "agent.keyConfigured": "API Key：{key}",
      "agent.keyNone": "API Key：填你在中心创建的虚拟 key（Admin → Virtual Keys）",
      "agent.modelsTitle": "1. 获取模型列表（应返回 JSON 的 data 数组）：",
      "agent.modelsCmd": 'curl -s {url}/v1/models -H "Authorization: Bearer {key}"',
      "agent.chatTitle": "2. 发一条测试请求（只需测一次：从第 1 步结果里随便挑一个模型名替换 <model>）：",
      "agent.chatCmd":
        'curl -s {url}/v1/chat/completions -H "Authorization: Bearer {key}" -H "content-type: application/json" -d \'{"model":"<model>","messages":[{"role":"user","content":"ping"}],"max_tokens":8}\'',
      "agent.checkNote": "两步都返回正常 JSON（不是 401/404）就说明配置正确。",
    },
  };

  const LOCALES = ["en", "zh"];
  const PREFERENCES = ["auto", "en", "zh"];

  /** 语言偏好只有 auto / en / zh，非法值回落 auto */
  function normalizeLocalePreference(value) {
    const v = String(value == null ? "" : value).trim().toLowerCase();
    return PREFERENCES.indexOf(v) >= 0 ? v : "auto";
  }

  /** 生效语言：显式偏好优先，auto 看系统语言（zh-* / zh_Hans 都算中文），其余回落 en */
  function resolveLocale(preference, systemLocale) {
    const pref = normalizeLocalePreference(preference);
    if (pref !== "auto") return pref;
    const sys = String(systemLocale == null ? "" : systemLocale).trim().toLowerCase();
    return sys === "zh" || sys.indexOf("zh-") === 0 || sys.indexOf("zh_") === 0 ? "zh" : "en";
  }

  /** 取文案；{name} 用 vars 替换。缺 key 时回落 en，再不行回 key 本身 */
  function t(locale, key, vars) {
    const table = MESSAGES[locale] || MESSAGES.en;
    let text = table[key];
    if (text === undefined) text = MESSAGES.en[key];
    if (text === undefined) return key;
    if (vars) {
      text = text.replace(/\{(\w+)\}/g, function (match, name) {
        return vars[name] === undefined || vars[name] === null ? match : String(vars[name]);
      });
    }
    return text;
  }

  return {
    MESSAGES: MESSAGES,
    LOCALES: LOCALES,
    PREFERENCES: PREFERENCES,
    normalizeLocalePreference: normalizeLocalePreference,
    resolveLocale: resolveLocale,
    t: t,
  };
});
