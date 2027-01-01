// A 侧 ingest 事务写入：TOFU 绑定检查 + 去重 + 写入 + 水位推进（单事务原子）。
// better-sqlite3 事务回调为同步执行，内部禁止 await。
// 同实例并发（同名误配两个进程）：SQLite 单写者串行化，后到事务读到已推进水位，
// 重复不可能（最坏整批被 skip）。

import { eq, and, sql } from "drizzle-orm";
import { db, initDatabase, tokenRecords, ingestTokensTable, syncInstancesTable } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import type { ValidatedIngestPayload, IngestRecordPayload } from "./validate";
import {
  dayKeyToUtcStart,
  getArchiveCutoffDay,
  requestArchivePass,
} from "@/lib/stats/archive";

// 序列化远程来源的 provider/agent：带 instance 前缀，与本机命名空间隔离
export function remotePrefixedName(instance: string, name: string): string {
  return `remote/${instance}/${name}`;
}

export interface IngestBatchResult {
  status: "ok" | "instance_mismatch" | "token_disabled";
  received: number;
  skipped: number; // 批内跳过（含水位去重与 invalid）
  skippedInvalid: number[]; // 校验失败（batch 内无法写入）的记录 id
  watermark: number;
  boundUid: string;
}

// 单条记录的写库映射（virtual_key_id 置哨兵 -1：远程来源标记 + 防转发级联）
export function toStoredRecord(
  instanceUid: string,
  instance: string,
  record: IngestRecordPayload
): Record<string, unknown> {
  return {
    model: record.model,
    provider: remotePrefixedName(instance, record.provider),
    agent: remotePrefixedName(instance, record.agent),
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheRead: record.cacheRead,
    cacheWrite: record.cacheWrite,
    status: record.status ?? null,
    latencyMs: record.latencyMs ?? null,
    ttftMs: record.ttftMs ?? null,
    virtualKeyId: -1,
    userAgent: record.userAgent ?? null,
    sessionId: record.sessionId ?? null,
    requestModel: record.requestModel ?? null,
    endpointKind: record.endpointKind ?? null,
    remoteInstanceUid: instanceUid,
    createdAt: record.createdAt,
  };
}

// 事务写入入口：token 信息（含事务前读取的 boundUid）与 payload
export async function ingestRecords(
  payload: ValidatedIngestPayload,
  token: { id: number; boundUid: string | null }
): Promise<IngestBatchResult> {
  await initDatabase();
  // 本批写入里最早的 created_at：用于判定“是否有落在归档窗口之前的历史行”
  let earliestInserted = null as string | null;
  // 供筛选项缓存判断新值（remote/ 前缀名也算新值，第一次推送就会进下拉）
  const insertedValues: Array<{
    provider: string;
    model: string;
    agent: string;
    userAgent: string | null;
  }> = [];
  const result = await withSkipCache(() =>
    db.transaction((tx: any) => {
      const nowIso = new Date().toISOString();

      // TOFU 绑定检查（事务内重新读取，防并发竞态）：按 uid 绑定/比对
      const tokenRow = tx
        .select()
        .from(ingestTokensTable)
        .where(eq(ingestTokensTable.id, token.id))
        .get();
      if (!tokenRow || tokenRow.enabled !== 1) {
        return { status: "token_disabled", received: 0, skipped: payload.records.length, skippedInvalid: [], watermark: 0, boundUid: tokenRow?.boundUid ?? token.boundUid ?? "" };
      }
      let boundUid = tokenRow.boundUid ?? null;
      if (boundUid === null) {
        tx.update(ingestTokensTable)
          .set({ boundUid: payload.instanceUid, lastUsedAt: nowIso })
          .where(eq(ingestTokensTable.id, token.id))
          .run();
        boundUid = payload.instanceUid;
      } else if (boundUid !== payload.instanceUid) {
        return { status: "instance_mismatch", received: 0, skipped: payload.records.length, skippedInvalid: [], watermark: 0, boundUid };
      } else {
        tx.update(ingestTokensTable)
          .set({ lastUsedAt: nowIso })
          .where(eq(ingestTokensTable.id, token.id))
          .run();
      }

      // 水位行：uid 主键；epoch 不一致 → 重置为 0（B 重建 DB 场景）
      const instanceRow = tx
        .select()
        .from(syncInstancesTable)
        .where(eq(syncInstancesTable.uid, payload.instanceUid))
        .get();
      let watermark = 0;
      if (instanceRow && instanceRow.epoch === payload.epoch) {
        watermark = Number(instanceRow.lastRecordId) || 0;
      } else {
        tx.insert(syncInstancesTable)
          .values({ uid: payload.instanceUid, instanceName: payload.instance, epoch: payload.epoch, lastRecordId: 0, updatedAt: nowIso })
          .onConflictDoUpdate({
            target: syncInstancesTable.uid,
            set: { instanceName: payload.instance, epoch: payload.epoch, lastRecordId: 0, updatedAt: nowIso },
          })
          .run();
      }

      // 去重：sourceRecordId <= 水位 的记录跳过
      const toWrite: Array<Record<string, unknown>> = [];
      let maxSourceRecordId = watermark;
      for (const record of payload.records) {
        if (record.sourceRecordId <= watermark) continue;
        toWrite.push(toStoredRecord(payload.instanceUid, payload.instance, record));
        if (earliestInserted === null || record.createdAt < earliestInserted) {
          earliestInserted = record.createdAt;
        }
        if (record.sourceRecordId > maxSourceRecordId) {
          maxSourceRecordId = record.sourceRecordId;
        }
      }

      if (toWrite.length > 0) {
        tx.insert(tokenRecords).values(toWrite).run();
      }
      for (const value of toWrite) {
        insertedValues.push({
          provider: String(value.provider),
          model: String(value.model),
          agent: String(value.agent),
          userAgent: (value.userAgent as string | null) ?? null,
        });
      }
      // 每次推送顺带刷新展示名（改名即时生效，不受水位条件限制）
      tx.update(syncInstancesTable)
        .set({ instanceName: payload.instance })
        .where(eq(syncInstancesTable.uid, payload.instanceUid))
        .run();

      // 条件推进水位（只升不降）
      tx.update(syncInstancesTable)
        .set({ lastRecordId: maxSourceRecordId, updatedAt: nowIso })
        .where(
          and(
            eq(syncInstancesTable.uid, payload.instanceUid),
            eq(syncInstancesTable.epoch, payload.epoch),
            sql`${syncInstancesTable.lastRecordId} < ${maxSourceRecordId}`
          )
        )
        .run();

      return {
        status: "ok",
        received: toWrite.length,
        // skipped 语义 = 批内未写入总条数（水位去重 + 校验失败均计入）
        skipped: payload.records.length + payload.skippedInvalid.length - toWrite.length,
        skippedInvalid: payload.skippedInvalid,
        watermark: maxSourceRecordId,
        boundUid: boundUid ?? "",
      };
    })
  );

  // 迟到的历史行 + 筛选项缓存失效：
  // B 端停机 > 保留窗口后补推、或 epoch 重置/重建 DB 导致全量重推时，这批记录会插进
  // cutoff 之前的旧天。归档的 id 水位能发现它们（下一轮会整日重建），但默认调度 6h ——
  // 这里主动请求一轮，让 Total Summary 立刻反映补推的数据。不阻塞响应、失败只记日志。
  if (insertedValues.length > 0) {
    const { noteRecordValues } = await import("@/lib/filter-options");
    for (const value of insertedValues) noteRecordValues(value);
  }
  if (earliestInserted) {
    const cutoff = await getArchiveCutoffDay();
    if (cutoff && earliestInserted < dayKeyToUtcStart(cutoff)) {
      requestArchivePass("ingest");
    }
  }

  return result;
}