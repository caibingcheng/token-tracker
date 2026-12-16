// 桌面外壳纯逻辑单测（node --test，无需安装 electron）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DEFAULT_PORT,
  isLoopbackHost,
  isPrivateCenterHost,
  normalizeConfig,
  baseUrl,
  statusBaseUrl,
  relayEnv,
  autostartDesktopEntry,
  agentInstructions,
} = require("../src/core");

test("normalizeConfig：默认 11333 + 回环监听", () => {
  const cfg = normalizeConfig({ centerUrl: "https://center.example.com" });
  assert.equal(cfg.port, DEFAULT_PORT);
  assert.equal(cfg.port, 11333);
  assert.equal(cfg.hostname, "127.0.0.1");
  assert.equal(cfg.deviceName, "relay-desktop");
  assert.equal(cfg.vk, "");
  assert.equal(cfg.centerUrl, "https://center.example.com");
});

test("normalizeConfig：去掉末尾斜杠，允许子路径", () => {
  assert.equal(
    normalizeConfig({ centerUrl: "https://example.com/tt/" }).centerUrl,
    "https://example.com/tt"
  );
});

test("normalizeConfig：拒绝非法输入", () => {
  assert.throws(() => normalizeConfig({ centerUrl: "" }), /Center URL is required/);
  assert.throws(() => normalizeConfig({ centerUrl: "ftp://x" }), /http/);
  assert.throws(() => normalizeConfig({ centerUrl: "not a url" }), /valid URL/);
  assert.throws(() => normalizeConfig({ centerUrl: "http://x", port: 0 }), /Port/);
  assert.throws(() => normalizeConfig({ centerUrl: "http://x", port: 70000 }), /Port/);
});

test("只监听回环：旧配置里的 allowNonLoopback 也忽略", () => {
  const cfg = normalizeConfig({ centerUrl: "http://127.0.0.1:3001", allowNonLoopback: true, port: 11333 });
  assert.equal(cfg.hostname, "127.0.0.1");
  assert.equal(cfg.allowNonLoopback, undefined);
  assert.equal(baseUrl(cfg), "http://127.0.0.1:11333");
  assert.equal(statusBaseUrl(cfg), "http://127.0.0.1:11333");
});

test("relayEnv：剥掉中心专用变量，vk 不进 env", () => {
  const cfg = normalizeConfig({ centerUrl: "http://127.0.0.1:3001", vk: "vk-secret", port: 11333 });
  const env = relayEnv(
    cfg,
    { statePath: "/tmp/relay.state.json" },
    {
      PATH: "/usr/bin",
      SQLITE_DATABASE_PATH: "/x.db",
      ADMIN_API_KEY: "a",
      LOCAL_ADMIN_BYPASS: "1",
      GATEWAY_SECRET: "s",
      RELAY_VK: "vk-should-be-dropped",
    }
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.CENTER_URL, "http://127.0.0.1:3001");
  assert.equal(env.HOSTNAME, "127.0.0.1");
  assert.equal(env.PORT, "11333");
  assert.equal(env.RELAY_STATE_PATH, "/tmp/relay.state.json");
  assert.equal(env.RELAY_ALLOW_VK_NON_LOOPBACK, undefined);
  for (const k of ["SQLITE_DATABASE_PATH", "ADMIN_API_KEY", "LOCAL_ADMIN_BYPASS", "GATEWAY_SECRET", "RELAY_VK"]) {
    assert.equal(env[k], undefined, `${k} must be stripped`);
  }
  assert.equal(JSON.stringify(env).includes("vk-secret"), false);
});

test("relayEnv：透传 ALLOW_PRIVATE_UPSTREAMS，监听恒为回环", () => {
  const cfg = normalizeConfig({ centerUrl: "https://center.example.com", allowNonLoopback: true });
  const env = relayEnv(cfg, { statePath: "/tmp/s.json" }, { PATH: "/usr/bin", ALLOW_PRIVATE_UPSTREAMS: "true" });
  assert.equal(env.HOSTNAME, "127.0.0.1");
  assert.equal(env.ALLOW_PRIVATE_UPSTREAMS, "true");
});

test("isLoopbackHost", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.4"), false);
});

test("isPrivateCenterHost：内网/环回认，公网不认", () => {
  for (const h of [
    "localhost",
    "box.local",
    "127.0.0.1",
    "10.0.0.5",
    "172.16.0.9",
    "192.168.1.10",
    "100.64.1.2",
    "::1",
    "fd00::1",
  ]) {
    assert.equal(isPrivateCenterHost(h), true, h);
  }
  for (const h of ["8.8.8.8", "example.com", "172.32.0.1", "center.example.com"]) {
    assert.equal(isPrivateCenterHost(h), false, h);
  }
});

test("relayEnv：内网 http 中心自动开 ALLOW_PRIVATE_UPSTREAMS，公网不开", () => {
  const lan = normalizeConfig({ centerUrl: "http://192.168.1.10:3000" });
  const lanEnv = relayEnv(lan, { statePath: "/tmp/s.json" }, { PATH: "/usr/bin" });
  assert.equal(lanEnv.ALLOW_PRIVATE_UPSTREAMS, "true");

  const wan = normalizeConfig({ centerUrl: "https://center.example.com" });
  const wanEnv = relayEnv(wan, { statePath: "/tmp/s.json" }, { PATH: "/usr/bin" });
  assert.equal(wanEnv.ALLOW_PRIVATE_UPSTREAMS, undefined);
});

test("autostartDesktopEntry：带空格的可执行路径加引号", () => {
  const entry = autostartDesktopEntry("/home/u/App Dir/token tracker", ["--hidden"]);
  assert.match(entry, /^\[Desktop Entry\]/);
  assert.match(entry, /Exec="\/home\/u\/App Dir\/token tracker" --hidden/);
  assert.match(entry, /X-GNOME-Autostart-enabled=true/);
});

test("agentInstructions：配了 vk 就带上 key，没配提示自带中心 vk", () => {
  const withVk = normalizeConfig({ centerUrl: "http://127.0.0.1:3000", vk: "vk-abc" });
  const text = agentInstructions(withVk, "zh");
  assert.match(text, /http:\/\/127\.0\.0\.1:11333\/v1/);
  assert.match(text, /vk-abc/);
  assert.equal(/随便填|兜底|any value|falls back/.test(text), false);
  assert.equal(/0\.0\.0\.0|局域网/.test(text), false);

  const noVk = normalizeConfig({ centerUrl: "http://127.0.0.1:3000" });
  const zh = agentInstructions(noVk, "zh");
  assert.match(zh, /虚拟 key/);
  assert.equal(zh.includes("vk-"), false);
  // 没配 vk 时命令里的 key 是占位符
  assert.match(zh, /Bearer <your-key>/);

  const en = agentInstructions(withVk, "en");
  assert.match(en, /Base URL \(OpenAI-compatible\): http:\/\/127\.0\.0\.1:11333\/v1/);
  assert.match(en, /API key: vk-abc/);

  // BYOK 说明：带 models 获取 + 测试请求 + 验收标准
  for (const body of [text, en]) {
    assert.match(body, /BYOK/i);
    assert.match(body, /\/v1\/models/);
    assert.match(body, /\/v1\/chat\/completions/);
    assert.match(body, /401\/404/);
  }
  assert.match(text, /Bearer vk-abc/);
});
