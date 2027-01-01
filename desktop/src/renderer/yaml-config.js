// 设置页「YAML 配置」的极简解析/生成（UMD：renderer <script> 用，node --test 也能 require）。
// 只支持单层 `key: value`（配置项全是扁平标量，不需要完整 YAML）：空行、`#` 注释、`---` 忽略；
// 值可用单/双引号包裹。YAML 是**替换原则**：只返回出现过的字段（patch），没写的保持现状。
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.YamlConfig = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ALLOWED_KEYS = ["centerUrl", "deviceName", "port", "locale", "theme", "autostart"];
  const LOCALES = ["auto", "en", "zh"];
  const THEMES = ["system", "light", "dark"];
  const TRUE_VALUES = ["true", "yes", "on", "1"];
  const FALSE_VALUES = ["false", "no", "off", "0"];

  function fail(key, vars) {
    return { ok: false, error: { key, vars: vars || {} } };
  }

  /** 去值两边的引号；末尾注释（` #…`）只在未加引号时截断 */
  function unquote(value) {
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, 1);
      return end > 0 ? value.slice(1, end) : value.slice(1);
    }
    const hash = value.indexOf(" #");
    return hash >= 0 ? value.slice(0, hash).trim() : value;
  }

  /** 解析 YAML 文本 → { ok: true, patch } 或 { ok: false, error: { key, vars } } */
  function parseYamlConfig(text) {
    const patch = {};
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line === "" || line.startsWith("#") || line === "---" || line === "...") continue;
      const colon = line.indexOf(":");
      if (colon <= 0) return fail("err.yaml.syntax", { line: i + 1, text: line });
      const key = line.slice(0, colon).trim();
      const value = unquote(line.slice(colon + 1).trim());
      if (ALLOWED_KEYS.indexOf(key) < 0) return fail("err.yaml.unknownKey", { key });
      if (key === "port") {
        const port = Number(value);
        if (value === "" || !Number.isInteger(port) || port < 1 || port > 65535) {
          return fail("err.port");
        }
        patch.port = port;
        continue;
      }
      if (key === "locale") {
        const pref = value.toLowerCase();
        if (LOCALES.indexOf(pref) < 0) return fail("err.yaml.badLocale", { value });
        patch.locale = pref;
        continue;
      }
      if (key === "theme") {
        const pref = value.toLowerCase();
        if (THEMES.indexOf(pref) < 0) return fail("err.yaml.badTheme", { value });
        patch.theme = pref;
        continue;
      }
      if (key === "autostart") {
        const flag = value.toLowerCase();
        if (TRUE_VALUES.indexOf(flag) >= 0) {
          patch.autostart = true;
          continue;
        }
        if (FALSE_VALUES.indexOf(flag) >= 0) {
          patch.autostart = false;
          continue;
        }
        return fail("err.yaml.badBoolean", { value });
      }
      patch[key] = value;
    }
    return { ok: true, patch };
  }

  /**
   * 把当前配置渲染成可编辑/可分享的 YAML。
   * cfg: { centerUrl, deviceName, port, locale, theme, autostart }
   */
  function formatYamlConfig(cfg) {
    const src = cfg && typeof cfg === "object" ? cfg : {};
    const lines = [
      "# Token Tracker Relay — 只写要改的字段，没写的保持现状（只改出现过的项）",
      `centerUrl: ${src.centerUrl || ""}`,
      `deviceName: ${src.deviceName || "relay-desktop"}`,
      `port: ${Number.isInteger(src.port) ? src.port : 11333}`,
      `locale: ${src.locale || "auto"}`,
      `theme: ${src.theme || "system"}`,
      `autostart: ${src.autostart === true ? "true" : "false"}`,
    ];
    return lines.join("\n") + "\n";
  }

  return {
    ALLOWED_KEYS: ALLOWED_KEYS,
    parseYamlConfig: parseYamlConfig,
    formatYamlConfig: formatYamlConfig,
  };
});
