import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { execFileSync } from "child_process";

// 静态扫描：所有写 `token_records` 的地方必须同时调用筛选项缓存钩子
// （`noteRecordValues` / `noteRecordDevice`），否则新增的 provider/model/agent/UA/device
// 要等 10 分钟后台 TTL 过期才会出现在筛选下拉里。
//
// 与 `src/lib/auth/guard-scan.test.ts` 同一路数：宁可让新写入口在 CI 上直接失败，
// 也不要靠人记住这条约定。文件清单从 git ls-files 取，避免递归扫 node_modules / build。

const ROOT = join(__dirname, "..", "..");

function listSourceFiles(): string[] {
  const out = execFileSync(
    "git",
    ["ls-files", "src/**/*.ts", "src/**/*.tsx"],
    { cwd: ROOT, encoding: "utf8" }
  );
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.includes(".test."));
}

describe("token_records 写入口必须挂筛选项缓存钩子", () => {
  it("每个 insert(tokenRecords) 所在文件都调用了 noteRecordValues / noteRecordDevice", () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles()) {
      const source = readFileSync(join(ROOT, file), "utf8");
      const writes = /insert\(tokenRecords\)/.test(source);
      if (!writes) continue;
      const hooked =
        /noteRecordValues\s*\(/.test(source) || /noteRecordDevice\s*\(/.test(source);
      if (!hooked) offenders.push(file);
    }
    expect(
      offenders,
      `这些文件写 token_records 但没调用筛选项缓存钩子：${offenders.join(", ")}`
    ).toEqual([]);
  });
});
