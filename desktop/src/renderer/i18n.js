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
      "row.fingerprint": "Fingerprint",
      "row.lastPlan": "Last plan",
      "row.latency": "Latency",
      "row.version": "Version",
      "btn.copy": "Copy",
      "btn.copyCode": "Copy code",
      "btn.start": "Start",
      "btn.stop": "Stop",
      "btn.restart": "Restart",
      "btn.reauth": "Reauth",
      "btn.save": "Save",
      "btn.openLog": "Open log",
      "dialog.confirm": "Confirm",
      "dialog.cancel": "Cancel",
      "confirm.stop.title": "Stop relay?",
      "confirm.stop.body":
        "Agents using this relay will lose connection until you start it again.",
      "confirm.restart.title": "Restart relay?",
      "confirm.restart.body": "In-flight requests will be dropped. Pairing is kept.",
      "confirm.reauth.title": "Re-pair this relay?",
      "confirm.reauth.body":
        "Clears the device token; an admin must authorize a new pair code on the center.",
      "confirm.save.title": "Apply connection settings?",
      "confirm.save.body":
        "{fields} changed — the relay restarts to apply them; in-flight requests are dropped, pairing is kept.",
      "h2.status": "Connection",
      "h2.settings": "Settings",
      "tab.ui": "Form",
      "tab.yaml": "YAML",
      "hint.yaml":
        "YAML replaces only the fields it contains; omitted fields keep their current value. Fields: centerUrl, deviceName, port, locale, theme, autostart.",
      "h2.log": "Relay log",
      "log.empty": "(no output yet)",
      "field.centerUrl": "Center URL",
      "field.deviceName": "Device name",
      "field.port": "Port",
      "field.autostart": "Start on login",
      "field.locale": "Language",
      "field.theme": "Theme",
      "option.themeSystem": "Follow system",
      "option.themeLight": "Light",
      "option.themeDark": "Dark",
      "hint.centerUrl":
        "Plain http is allowed for loopback/LAN centers (http://192.168.x.x:3000, localhost, *.local). Public hosts must use https.",
      "option.auto": "Follow system",
      "state.running": "running (pid {pid})",
      "state.stoppedExit": "stopped (exit {code} at {time})",
      "state.stopped": "stopped",
      "pair.paired": "paired",
      "pair.unpaired": "not paired",
      "pair.waiting": "waiting for authorization",
      "pair.waitingTip": "Enter this code on the center under Admin → Devices",
      "pair.error": "pairing error: {detail}",
      "msg.stateError": "state error: {message}",
      "msg.baseUrlCopied": "Base URL copied",
      "msg.pairCodeCopied": "Pair code copied",
      "msg.noPendingPairCode": "No pending pair code",
      "msg.openLogMissing": "No log file yet",
      "msg.relayStarted": "Relay started",
      "msg.relayStopped": "Relay stopped",
      "msg.relayRestarted": "Relay restarted",
      "msg.reauthStarted": "Reauth started — authorize the new code on the center",
      "msg.saved": "Saved",
      "err.centerUrlRequired": "Center URL is required",
      "err.centerUrlInvalid": "Center URL is not a valid URL",
      "err.centerUrlScheme": "Center URL must start with http:// or https://",
      "err.port": "Port must be an integer between 1 and 65535",
      "err.yaml.syntax": "Invalid YAML on line {line}: {text}",
      "err.yaml.unknownKey": "Unknown field: {key} (allowed: centerUrl, deviceName, port, locale, theme, autostart)",
      "err.yaml.badTheme": "theme must be system, light or dark (got {value})",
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
    },
    zh: {
      "row.state": "状态",
      "row.baseUrl": "Base URL",
      "row.pairing": "配对",
      "row.fingerprint": "指纹",
      "row.lastPlan": "上次 plan",
      "row.latency": "延迟",
      "row.version": "版本",
      "btn.copy": "复制",
      "btn.copyCode": "复制配对码",
      "btn.start": "启动",
      "btn.stop": "停止",
      "btn.restart": "重启",
      "btn.reauth": "重新配对",
      "btn.save": "保存",
      "btn.openLog": "打开日志",
      "dialog.confirm": "确定",
      "dialog.cancel": "取消",
      "confirm.stop.title": "停止 relay？",
      "confirm.stop.body": "使用这个 relay 的 agent 会断开连接，需要重新启动才能恢复。",
      "confirm.restart.title": "重启 relay？",
      "confirm.restart.body": "正在进行的请求会被中断；配对状态保留。",
      "confirm.reauth.title": "重新配对？",
      "confirm.reauth.body": "会清除 device token，需要管理员在中心重新授权新的配对码。",
      "confirm.save.title": "应用新的连接配置？",
      "confirm.save.body":
        "{fields} 有改动 —— 需要重启 relay 才能生效，会中断正在进行的请求；配对状态保留。",
      "h2.status": "连接",
      "h2.settings": "设置",
      "tab.ui": "表单",
      "tab.yaml": "YAML",
      "hint.yaml":
        "YAML 是替换原则：只写要改的字段，没写的保持现状。可写字段：centerUrl、deviceName、port、locale、theme、autostart。",
      "h2.log": "relay 日志",
      "log.empty": "（暂无输出）",
      "field.centerUrl": "中心地址",
      "field.deviceName": "设备名",
      "field.port": "端口",
      "field.autostart": "开机自启",
      "field.locale": "语言",
      "field.theme": "主题",
      "option.themeSystem": "跟随系统",
      "option.themeLight": "浅色",
      "option.themeDark": "深色",
      "hint.centerUrl":
        "本机/内网中心（http://192.168.x.x:3000、localhost、*.local）允许明文 http；公网地址必须用 https。",
      "option.auto": "跟随系统",
      "state.running": "运行中（pid {pid}）",
      "state.stoppedExit": "已停止（退出码 {code}，{time}）",
      "state.stopped": "已停止",
      "pair.paired": "已配对",
      "pair.unpaired": "未配对",
      "pair.waiting": "等待授权",
      "pair.waitingTip": "在中心的 Admin → Devices 输入这个配对码",
      "pair.error": "配对失败：{detail}",
      "msg.stateError": "读取状态失败：{message}",
      "msg.baseUrlCopied": "已复制 Base URL",
      "msg.pairCodeCopied": "已复制配对码",
      "msg.noPendingPairCode": "当前没有待授权的配对码",
      "msg.openLogMissing": "还没有日志文件",
      "msg.relayStarted": "relay 已启动",
      "msg.relayStopped": "relay 已停止",
      "msg.relayRestarted": "relay 已重启",
      "msg.reauthStarted": "已开始重新配对 — 在中心授权新的配对码",
      "msg.saved": "已保存",
      "err.centerUrlRequired": "必须填写中心地址",
      "err.centerUrlInvalid": "中心地址不是合法 URL",
      "err.centerUrlScheme": "中心地址必须以 http:// 或 https:// 开头",
      "err.port": "端口必须是 1–65535 的整数",
      "err.yaml.syntax": "第 {line} 行不是合法的 YAML 键值：{text}",
      "err.yaml.unknownKey": "未知字段：{key}（可写：centerUrl、deviceName、port、locale、theme、autostart）",
      "err.yaml.badTheme": "theme 只能是 system、light 或 dark（当前：{value}）",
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
