// i18n 纯逻辑单测（node --test）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MESSAGES,
  normalizeLocalePreference,
  resolveLocale,
  t,
} = require("../src/renderer/i18n");

test("normalizeLocalePreference：只认 auto/en/zh，其余回落 auto", () => {
  assert.equal(normalizeLocalePreference("zh"), "zh");
  assert.equal(normalizeLocalePreference("EN"), "en");
  assert.equal(normalizeLocalePreference("auto"), "auto");
  assert.equal(normalizeLocalePreference(""), "auto");
  assert.equal(normalizeLocalePreference(undefined), "auto");
  assert.equal(normalizeLocalePreference("fr"), "auto");
});

test("resolveLocale：auto 跟系统语言（zh 开头 → zh，其余 en）", () => {
  assert.equal(resolveLocale("auto", "zh-CN"), "zh");
  assert.equal(resolveLocale("auto", "zh"), "zh");
  assert.equal(resolveLocale("auto", "zh-Hans-CN"), "zh");
  assert.equal(resolveLocale("auto", "zh_TW"), "zh");
  assert.equal(resolveLocale("auto", "en-US"), "en");
  assert.equal(resolveLocale("auto", "ja-JP"), "en");
  assert.equal(resolveLocale("auto", ""), "en");
  assert.equal(resolveLocale("auto", undefined), "en");
});

test("resolveLocale：显式偏好压过系统语言", () => {
  assert.equal(resolveLocale("en", "zh-CN"), "en");
  assert.equal(resolveLocale("zh", "en-US"), "zh");
});

test("t：取文案 + {var} 替换 + 缺 key 回落英文/原 key", () => {
  assert.equal(t("en", "btn.save"), "Save");
  assert.equal(t("zh", "btn.save"), "保存");
  assert.equal(t("zh", "state.running", { pid: 42 }), "运行中（pid 42）");
  assert.equal(t("en", "pair.pairedAs", { name: "desk" }), 'paired as "desk"');
  assert.equal(t("zh", "no.such.key"), "no.such.key");
  // 缺变量时保留 {name} 占位，不吐 undefined
  assert.equal(t("zh", "pair.pairedAs", {}), '已配对："{name}"');
});

test("字典完整性：en/zh key 集合一致，值非空", () => {
  const en = Object.keys(MESSAGES.en).sort();
  const zh = Object.keys(MESSAGES.zh).sort();
  assert.deepEqual(zh, en);
  for (const lang of ["en", "zh"]) {
    for (const [key, value] of Object.entries(MESSAGES[lang])) {
      assert.equal(typeof value, "string", `${lang}/${key}`);
      assert.notEqual(value.trim(), "", `${lang}/${key}`);
    }
  }
});
