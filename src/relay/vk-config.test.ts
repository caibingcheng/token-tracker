// relay 配置 vk：指纹派生（不存明文）+ 非回环监听策略
import { describe, it, expect, afterEach } from "vitest";
import { virtualKeyFingerprint } from "@/lib/gateway/vk-fingerprint";
import {
  configuredVkFingerprint,
  resetConfiguredVkForTests,
  setConfiguredVkToken,
  vkHostAllowed,
} from "./vk-config";

const ORIG_ALLOW = process.env.RELAY_ALLOW_VK_NON_LOOPBACK;

afterEach(() => {
  resetConfiguredVkForTests();
  if (ORIG_ALLOW === undefined) delete process.env.RELAY_ALLOW_VK_NON_LOOPBACK;
  else process.env.RELAY_ALLOW_VK_NON_LOOPBACK = ORIG_ALLOW;
});

describe("relay vk 配置", () => {
  it("只保留指纹，空串/空白等于清空", () => {
    expect(configuredVkFingerprint()).toBeNull();
    setConfiguredVkToken("vk-conf");
    expect(configuredVkFingerprint()).toBe(virtualKeyFingerprint("vk-conf"));
    expect(configuredVkFingerprint()).not.toContain("vk-conf");
    setConfiguredVkToken("   ");
    expect(configuredVkFingerprint()).toBeNull();
    setConfiguredVkToken("vk-conf");
    setConfiguredVkToken(null);
    expect(configuredVkFingerprint()).toBeNull();
  });

  it("没配 vk 时任何监听地址都放行", () => {
    expect(vkHostAllowed("0.0.0.0")).toBe(true);
    expect(vkHostAllowed("::")).toBe(true);
  });

  it("配了 vk 只许监听回环；非回环需显式开关", () => {
    setConfiguredVkToken("vk-conf");
    expect(vkHostAllowed("127.0.0.1")).toBe(true);
    expect(vkHostAllowed("::1")).toBe(true);
    expect(vkHostAllowed("localhost")).toBe(true);
    expect(vkHostAllowed("0.0.0.0")).toBe(false);
    expect(vkHostAllowed("192.168.1.5")).toBe(false);
    process.env.RELAY_ALLOW_VK_NON_LOOPBACK = "true";
    expect(vkHostAllowed("0.0.0.0")).toBe(true);
    process.env.RELAY_ALLOW_VK_NON_LOOPBACK = "1";
    expect(vkHostAllowed("192.168.1.5")).toBe(true);
    process.env.RELAY_ALLOW_VK_NON_LOOPBACK = "0";
    expect(vkHostAllowed("0.0.0.0")).toBe(false);
  });
});
