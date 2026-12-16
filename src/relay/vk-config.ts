// relay 侧配置的虚拟 key（可选兜底）：客户端不带 vk（或带的 key 被中心判为无效）时用它。
// 凭证不落盘明文、不进 env / 命令行（ps 与 /proc/PID/environ 都能看），只由桌面外壳经 IPC
// 注入一次；relay 只留 sha256 指纹（与中心 vk 指纹同算法），明文连内存都不长期持有。
import { virtualKeyFingerprint } from "@/lib/gateway/vk-fingerprint";
import { isLoopbackHost } from "@/lib/gateway/url-guard";

let fp: string | null = null;

export function setConfiguredVkToken(token: string | null): void {
  const trimmed = typeof token === "string" ? token.trim() : "";
  fp = trimmed === "" ? null : virtualKeyFingerprint(trimmed);
}

export function configuredVkFingerprint(): string | null {
  return fp;
}

/** 非回环监听 + 配置 vk 的显式开关（默认关：等于把长期凭证借给能连上来的任何人） */
export function vkNonLoopbackAllowed(): boolean {
  const v = process.env.RELAY_ALLOW_VK_NON_LOOPBACK;
  return v === "true" || v === "1";
}

export function vkHostAllowed(hostname: string): boolean {
  if (fp === null) return true;
  return vkNonLoopbackAllowed() || isLoopbackHost(hostname);
}

/** 测试用：清掉模块级状态（生产代码没有任何调用点） */
export function resetConfiguredVkForTests(): void {
  fp = null;
}
