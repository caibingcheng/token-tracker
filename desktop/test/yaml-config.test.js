// YAML 配置解析/生成单测（node --test）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseYamlConfig, formatYamlConfig, ALLOWED_KEYS } = require("../src/renderer/yaml-config");

test("parseYamlConfig：只返回出现的字段（替换原则）", () => {
  const res = parseYamlConfig("centerUrl: http://192.168.1.10:3000\n");
  assert.equal(res.ok, true);
  assert.deepEqual(res.patch, { centerUrl: "http://192.168.1.10:3000" });
  assert.deepEqual(Object.keys(res.patch), ["centerUrl"]);
});

test("parseYamlConfig：空行 / 注释 / --- / 引号 / 行尾注释", () => {
  const res = parseYamlConfig(
    [
      "# comment",
      "---",
      "",
      'deviceName: "my relay"   # trailing comment',
      "port: 11333",
      "vk: 'vk-abc'",
      "locale: ZH",
      "autostart: yes",
    ].join("\n")
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.patch, {
    deviceName: "my relay",
    port: 11333,
    vk: "vk-abc",
    locale: "zh",
    autostart: true,
  });
});

test("parseYamlConfig：vk 空值 = 清空（显式出现）", () => {
  const res = parseYamlConfig('vk: ""\n');
  assert.equal(res.ok, true);
  assert.deepEqual(res.patch, { vk: "" });
});

test("parseYamlConfig：未知字段 / 语法错 / 端口 / locale 报错", () => {
  const unknown = parseYamlConfig("foo: bar\n");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.key, "err.yaml.unknownKey");
  assert.equal(unknown.error.vars.key, "foo");

  const syntax = parseYamlConfig("just a line\n");
  assert.equal(syntax.ok, false);
  assert.equal(syntax.error.key, "err.yaml.syntax");
  assert.equal(syntax.error.vars.line, 1);

  assert.equal(parseYamlConfig("port: abc\n").error.key, "err.port");
  assert.equal(parseYamlConfig("port: 70000\n").error.key, "err.port");
  assert.equal(parseYamlConfig("locale: fr\n").error.key, "err.yaml.badLocale");
  assert.equal(parseYamlConfig("autostart: maybe\n").error.key, "err.yaml.badBoolean");
  assert.deepEqual(parseYamlConfig("autostart: false\n").patch, { autostart: false });
  assert.deepEqual(parseYamlConfig("autostart: off\n").patch, { autostart: false });
});

test("parseYamlConfig：空文本 = 空 patch（不改任何字段）", () => {
  const res = parseYamlConfig("  \n# only comments\n");
  assert.equal(res.ok, true);
  assert.deepEqual(res.patch, {});
});

test("formatYamlConfig：生成的文本可被 parse 回同样的配置且不含 vk 明文", () => {
  const yaml = formatYamlConfig({
    centerUrl: "http://127.0.0.1:3000",
    deviceName: "relay-desktop",
    port: 11333,
    locale: "auto",
    autostart: true,
  });
  assert.equal(/vk-[0-9a-f]/.test(yaml), false);
  const parsed = parseYamlConfig(yaml);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.patch, {
    centerUrl: "http://127.0.0.1:3000",
    deviceName: "relay-desktop",
    port: 11333,
    locale: "auto",
    autostart: true,
  });
  assert.deepEqual(ALLOWED_KEYS, ["centerUrl", "deviceName", "port", "vk", "locale", "autostart"]);
});
