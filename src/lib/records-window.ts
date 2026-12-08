// Records 明细页的查询窗口：只查最近 N 天。
//
// 与 Dashboard 的 range 上限（30 天）保持一致 —— 明细/趋势/延迟三处看到的是同一段
// 时间，避免「Trends 是 30 天、Records 能翻到两年前」这种口径错位；也让 raw 表可以在
// 将来按同一窗口滚动清理（归档区 token_daily_total 只服务全时段总量与热力图）。
export const RECORDS_MAX_RANGE_DAYS = 30;

/** Records 查询的下界（ISO）：早于这个时刻的记录不返回。 */
export function recordsWindowStartISO(now: Date = new Date()): string {
  return new Date(
    now.getTime() - RECORDS_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
}
