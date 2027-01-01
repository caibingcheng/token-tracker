// 归档任务的调度：进程内定时（启动后延迟一轮 + 固定间隔），带重入保护在 runArchivePass 内。
// 不放在 initDatabase：测试会反复建/关临时库，跑归档既无意义又拖慢用例。
// 间隔与保留天数都可以用 env 覆盖，admin 面板另有手动触发接口。
import { runArchivePass } from "./archive";

const START_DELAY_MS = parseInt(
  process.env.ARCHIVE_START_DELAY_MS || "30000",
  10
);
const INTERVAL_MS = parseInt(
  process.env.ARCHIVE_INTERVAL_MS || String(6 * 60 * 60 * 1000),
  10
);

const GLOBAL_KEY = Symbol.for("token-tracker.archive-scheduler");

export function startArchiveScheduler(): void {
  if (process.env.ARCHIVE_DISABLED === "1") return;
  const g = globalThis as Record<symbol, unknown>;
  if (g[GLOBAL_KEY]) return;
  g[GLOBAL_KEY] = true;

  const tick = () => {
    runArchivePass()
      .then((result) => {
        if (result.skipped) return;
        console.log(
          `[archive] cutoff=${result.cutoffDay ?? "-"} rebuilt=${result.rebuiltDays} failed=${result.failedDays} trimmed=${result.trimmedDays}`
        );
      })
      .catch((error) => {
        console.error("[archive] pass failed:", error);
      });
  };

  const first = setTimeout(tick, START_DELAY_MS);
  first.unref?.();
  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
}
