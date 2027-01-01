// 桌面外壳纯逻辑单测（node --test，无需安装 electron）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DEFAULT_PORT,
  isLoopbackHost,
  normalizeConfig,
  normalizeThemePreference,
  baseUrl,
  statusBaseUrl,
  relayEnv,
  autostartDesktopEntry,
} = require("../src/core");

test("normalizeConfig：默认 11333 + 回环监听", () => {
  const cfg = normalizeConfig({ centerUrl: "https://center.example.com" });
  assert.equal(cfg.port, DEFAULT_PORT);
  assert.equal(cfg.port, 11333);
  assert.equal(cfg.hostname, "127.0.0.1");
  assert.equal(cfg.deviceName, "relay-desktop");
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

test("relayEnv：剥掉中心专用变量", () => {
  const cfg = normalizeConfig({ centerUrl: "http://127.0.0.1:3001", port: 11333 });
  const env = relayEnv(
    cfg,
    { statePath: "/tmp/relay.state.json" },
    {
      PATH: "/usr/bin",
      SQLITE_DATABASE_PATH: "/x.db",
      ADMIN_API_KEY: "a",
      LOCAL_ADMIN_BYPASS: "1",
      GATEWAY_SECRET: "s",
    }
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.CENTER_URL, "http://127.0.0.1:3001");
  assert.equal(env.HOSTNAME, "127.0.0.1");
  assert.equal(env.PORT, "11333");
  assert.equal(env.RELAY_STATE_PATH, "/tmp/relay.state.json");
  for (const k of ["SQLITE_DATABASE_PATH", "ADMIN_API_KEY", "LOCAL_ADMIN_BYPASS", "GATEWAY_SECRET"]) {
    assert.equal(env[k], undefined, `${k} must be stripped`);
  }
});

test("relayEnv：只按白名单继承 env，父进程其他变量不外带", () => {
  const cfg = normalizeConfig({ centerUrl: "https://center.example.com" });
  const env = relayEnv(
    cfg,
    { statePath: "/tmp/s.json" },
    {
      PATH: "/usr/bin",
      HOME: "/home/u",
      GATEWAY_MAX_BODY_MB: "64",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem",
      GH_TOKEN: "ghp_secret",
      AWS_SECRET_ACCESS_KEY: "aws",
      RANDOM_USER_VAR: "x",
      SQLITE_DATABASE_PATH: "/x.db",
      GATEWAY_SECRET: "s",
    }
  );
  // 白名单内保留
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/home/u");
  assert.equal(env.GATEWAY_MAX_BODY_MB, "64");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/ssl/corp.pem");
  // 白名单外一律不带（含用户其他凭证与中心专用变量）
  for (const k of [
    "GH_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "RANDOM_USER_VAR",
    "SQLITE_DATABASE_PATH",
    "GATEWAY_SECRET",
  ]) {
    assert.equal(env[k], undefined, `${k} must not be inherited`);
  }
});

test("relayEnv：透传 ALLOW_PRIVATE_UPSTREAMS，监听恒为回环", () => {
  const cfg = normalizeConfig({ centerUrl: "https://center.example.com", allowNonLoopback: true });
  const env = relayEnv(cfg, { statePath: "/tmp/s.json" }, { PATH: "/usr/bin", ALLOW_PRIVATE_UPSTREAMS: "true" });
  assert.equal(env.HOSTNAME, "127.0.0.1");
  assert.equal(env.ALLOW_PRIVATE_UPSTREAMS, "true");
});

test("normalizeThemePreference：只认 system/light/dark，其余回落 system", () => {
  assert.equal(normalizeThemePreference("dark"), "dark");
  assert.equal(normalizeThemePreference("LIGHT"), "light");
  assert.equal(normalizeThemePreference("system"), "system");
  assert.equal(normalizeThemePreference(""), "system");
  assert.equal(normalizeThemePreference(undefined), "system");
  assert.equal(normalizeThemePreference("solarized"), "system");
});

test("isLoopbackHost", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.4"), false);
});

test("relayEnv：不替用户打开 ALLOW_PRIVATE_UPSTREAMS（内网中心由 relay 的中心例外处理）", () => {
  const lan = normalizeConfig({ centerUrl: "http://192.168.1.10:3000" });
  const lanEnv = relayEnv(lan, { statePath: "/tmp/s.json" }, { PATH: "/usr/bin" });
  assert.equal(lanEnv.ALLOW_PRIVATE_UPSTREAMS, undefined);
  assert.equal(lanEnv.CENTER_URL, "http://192.168.1.10:3000");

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
