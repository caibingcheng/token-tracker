import { randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { db, initDatabase, settingsTable } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import { encryptSecret, safeCompare } from "@/lib/gateway/crypto";
import { getEnvAdminKeysConfigured, getSetting, resolveSessionTtlMs } from "./settings";
import { signSessionToken, keyFingerprint } from "./session";

// 首次设置向导：仅当 DB 无 admin_api_key 且 env 无任何登录 key 时可执行，并且必须
// 持有一致性的一次性 bootstrap token（启动日志打印，见 getSetupToken）。
// 双重闸门判定必须严格：DB 无 key AND env 无 key AND token 匹配。

export class SetupNotAllowedError extends Error {
  constructor() {
    super("Setup is not allowed: admin key already configured");
    this.name = "SetupNotAllowedError";
  }
}

export class SetupTokenError extends Error {
  constructor() {
    super("Invalid setup token");
    this.name = "SetupTokenError";
  }
}

// 一次性 bootstrap token：未初始化实例（DB 无 key 且 env 无 key）的唯一入口凭证。
// 随机 128 bit，进程内生成并打印到启动日志（与 relay 配对码同一交互模式）；不落库、
// 不落盘，进程重启后重新生成（重启后重新看日志即可）。setup 成功后 canRunSetup() 恒
// false，入口随之关闭，token 自然作废。
let setupToken: string | null = null;

export function getSetupToken(): string {
  if (setupToken === null) setupToken = `st-${randomBytes(16).toString("hex")}`;
  return setupToken;
}

// 空输入不触发 token 生成（避免匿名请求凭空触发；生成本身无副作用但没必要）
export function verifySetupToken(input: unknown): boolean {
  if (typeof input !== "string" || input.trim() === "") return false;
  return safeCompare(input.trim(), getSetupToken());
}

// 仅当确实需要 setup 时把 token 打到日志（启动时调用；已配置 key 的实例不打印）
export async function announceSetupTokenIfNeeded(): Promise<void> {
  if (!(await canRunSetup())) return;
  console.log(
    "[setup] admin key is not configured. Open the web UI and paste this one-time setup token:\n" +
      `[setup]   ${getSetupToken()}`
  );
}

// 内存滑动窗口限流：setup 独立 bucket（与 login 同款模式）
const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_ATTEMPTS = 10;
const setupAttempts = new Map<string, number[]>();
let sweepCounter = 0;

export function checkSetupRateLimit(key: string): boolean {
  const now = Date.now();
  // 惰性清扫：每 64 次调用清理一次过期条目，防伪造 key 无界增长
  sweepCounter++;
  if (sweepCounter % 64 === 0) {
    setupAttempts.forEach((ts, k) => {
      if (ts.length === 0 || now - ts[ts.length - 1]! >= RATE_WINDOW_MS) {
        setupAttempts.delete(k);
      }
    });
  }
  const timestamps = (setupAttempts.get(key) ?? []).filter(
    (t) => now - t < RATE_WINDOW_MS
  );
  if (timestamps.length >= RATE_MAX_ATTEMPTS) {
    setupAttempts.set(key, timestamps);
    return true;
  }
  timestamps.push(now);
  setupAttempts.set(key, timestamps);
  return false;
}

// 闸门：DB 无 key AND env 无 key → true。
// env 判定用「已配置」：弱 env key 也算已配置，允许用于登录，
// 但不能被当成「未配置」把唯一 fail-open 入口（本向导）重新打开。
export async function canRunSetup(): Promise<boolean> {
  await initDatabase();
  if (await getSetting("admin_api_key")) return false;
  return getEnvAdminKeysConfigured().length === 0;
}

// 事务内 re-check 闸门 → 写入 admin_api_key → token_epoch + 1 → 签发会话 token。
// 事务保证并发双 POST 只有一个成功（better-sqlite3 串行化写事务）。
// 外层 withSkipCache：事务内 select 不走查询缓存，避免读到 10s 缓存旧值。
// 注意：better-sqlite3 事务回调为同步执行，内部禁止 await。
export async function runSetup(plainKey: string, setupTokenInput: string): Promise<string> {
  await initDatabase();
  if (getEnvAdminKeysConfigured().length > 0) {
    throw new SetupNotAllowedError();
  }
  // token 校验放在闸门之后：已初始化的实例先报 SetupNotAllowed（不产生 token 有效性 oracle）
  if (!verifySetupToken(setupTokenInput)) {
    throw new SetupTokenError();
  }
  const ttlMs = await resolveSessionTtlMs();
  return withSkipCache(() =>
    db.transaction((tx: any) => {
      const existing = tx
        .select()
        .from(settingsTable)
        .where(eq(settingsTable.key, "admin_api_key"))
        .get();
      if (existing?.value) {
        throw new SetupNotAllowedError();
      }

      tx.insert(settingsTable)
        .values({ key: "admin_api_key", value: encryptSecret(plainKey) })
        .onConflictDoUpdate({
          target: settingsTable.key,
          set: { value: encryptSecret(plainKey) },
        })
        .run();

      const epochRow = tx
        .select()
        .from(settingsTable)
        .where(eq(settingsTable.key, "token_epoch"))
        .get();
      const prevEpoch = Number(epochRow?.value ?? 0);
      const epoch = (Number.isFinite(prevEpoch) ? prevEpoch : 0) + 1;
      tx.insert(settingsTable)
        .values({ key: "token_epoch", value: String(epoch) })
        .onConflictDoUpdate({
          target: settingsTable.key,
          set: { value: String(epoch) },
        })
        .run();

      return signSessionToken(epoch, keyFingerprint(plainKey), ttlMs);
    })
  );
}
