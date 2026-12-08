// HTTP 层耗时对比（可复现）：起 build/server.js 打真实接口。
//
// 用法：
//   1. npm run build
//   2. node -e "const D=require('better-sqlite3');new D('data/token-tracker.db',{readonly:true}).backup('/tmp/perf.db')"
//   3. SQLITE_DATABASE_PATH=/tmp/perf.db node bench/perf-http.mjs
//
// 脚本会先清掉副本里的登录 key / TOTP 设置，改用 env ADMIN_API_KEY 登录（只改副本）。
// 两轮：API_CACHE_TTL_MS=0（真实计算量）与默认 10s（命中 SELECT 缓存）。
import { spawn } from "node:child_process";
import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import path from "node:path";

const PORT = Number(process.env.PERF_PORT || 3999);
const DB_PATH = process.env.SQLITE_DATABASE_PATH || "";
const ADMIN_KEY = ["perf", "bench", "admin", "key"].join("-");
// 同 perf-compare.mts：归一化后比 basename + 相对片段，堵住反斜杠/大小写绕过
const normalized = path.resolve(DB_PATH || ".").toLowerCase().replace(/\\/g, "/");
if (
  !DB_PATH ||
  path.basename(normalized) === "token-tracker.db" ||
  normalized.endsWith("/data/token-tracker.db")
) {
  console.error("refusing to run: set SQLITE_DATABASE_PATH to a COPY of the database");
  process.exit(1);
}
if (!existsSync(DB_PATH)) {
  console.error(`refusing to run: ${DB_PATH} does not exist (copy the db first)`);
  process.exit(1);
}
{
  const db = new Database(DB_PATH);
  db.prepare("DELETE FROM settings WHERE key LIKE '%api_key%' OR key LIKE 'totp%'").run();
  db.close();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withServer(cacheTtl, run) {
  const child = spawn(process.execPath, ["build/server.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOSTNAME: "127.0.0.1",
      SQLITE_DATABASE_PATH: DB_PATH,
      ADMIN_API_KEY: ADMIN_KEY,
      GATEWAY_SECRET: ["perf", "bench", "gateway", "secret"].join("-"),
      ARCHIVE_DISABLED: "1",
      API_CACHE_TTL_MS: cacheTtl,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    const base = `http://127.0.0.1:${PORT}`;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(base + "/manifest.webmanifest");
        if (r.status < 500) break;
      } catch {}
      await sleep(250);
    }
    const login = await fetch(base + "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: ADMIN_KEY }),
    });
    const { token } = await login.json();
    if (!token) throw new Error("login failed");
    const get = (p) => fetch(base + p, { headers: { "x-api-key": token } });
    await run(get);
  } finally {
    child.kill();
    await sleep(500);
  }
}

async function hit(label, get, path) {
  const s = performance.now();
  const r = await get(path);
  const body = await r.text();
  const ms = performance.now() - s;
  console.log(
    `| ${label} | ${ms.toFixed(0)}ms | ${(body.length / 1024).toFixed(0)}KB | ${r.status} |`
  );
}

const tableHeader = (title) => {
  console.log(`\n### ${title}\n`);
  console.log("| 请求 | 耗时 | 响应体 | 状态 |");
  console.log("|---|---:|---:|---:|");
};

tableHeader("真实 HTTP（无 SELECT 缓存，暴露计算量）");
await withServer("0", async (get) => {
  await hit("GET /api/dashboard?range=7d", get, "/api/dashboard?range=7d&tzOffset=-480");
  await hit("GET /api/dashboard?range=7d（再次）", get, "/api/dashboard?range=7d&tzOffset=-480");
  await hit("GET /api/dashboard?range=30d", get, "/api/dashboard?range=30d&tzOffset=-480");
  await hit("GET /api/dashboard?range=7d&provider=openai", get, "/api/dashboard?range=7d&tzOffset=-480&provider=openai");
  await hit("GET /api/records?limit=50", get, "/api/records?limit=50");
  await hit("GET /api/records?page=501", get, "/api/records?page=501&limit=50");
  await hit("GET /api/records?provider=openai", get, "/api/records?provider=openai&limit=50");
  await hit("GET /api/agents", get, "/api/agents");
  await hit("GET /api/agents（再次）", get, "/api/agents");
  await hit("GET /api/keys", get, "/api/keys");
  await hit("GET /api/keys（再次）", get, "/api/keys");
  await hit("GET /api/providers", get, "/api/providers");
  await hit("GET /api/providers（再次）", get, "/api/providers");
  await hit("GET /api/models", get, "/api/models");
  await hit("GET /api/models（再次）", get, "/api/models");
  await hit("GET /api/devices", get, "/api/devices");
  await hit("GET /api/devices（再次）", get, "/api/devices");
});

tableHeader("真实 HTTP（生产默认 10s SELECT 缓存）");
await withServer("10000", async (get) => {
  await hit("GET /api/dashboard?range=7d（首次=冷）", get, "/api/dashboard?range=7d&tzOffset=-480");
  await hit("GET /api/dashboard?range=7d（10s 内）", get, "/api/dashboard?range=7d&tzOffset=-480");
  await hit("GET /api/dashboard?range=30d（首次=冷）", get, "/api/dashboard?range=30d&tzOffset=-480");
  await hit("GET /api/dashboard?range=30d（10s 内）", get, "/api/dashboard?range=30d&tzOffset=-480");
});
