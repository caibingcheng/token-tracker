import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET as LIST_GET, POST as LIST_POST } from "./route";
import { GET as ITEM_GET, PATCH } from "./[id]/route";
import {
  closeDb,
  db,
  devicesTable,
  initDatabase,
  tokenRecords,
  upstreamDeviceBindingsTable,
  upstreamKeySealsTable,
  upstreamKeysTable,
  upstreamsTable,
} from "@/lib/db";
import { eq } from "drizzle-orm";
import { setAdminApiKey, getTokenEpoch, deleteSetting } from "@/lib/auth/settings";
import { signSessionToken, keyFingerprint } from "@/lib/auth/session";
import { withSkipCache } from "@/lib/db/cache";
import { decryptSecret, encryptSecret } from "@/lib/gateway/crypto";
import { generateDeviceKeypair, openDeviceKey } from "@/lib/gateway/lease";
import { POST as KEY_POST, GET as KEY_GET } from "./[id]/keys/route";
import { GET as MODELS_GET } from "./[id]/models/route";
import { healthTracker } from "@/lib/gateway/proxy-deps";
import { setOutboundFetchImpl } from "@/lib/gateway/outbound-fetch";

const ORIG_DB = process.env.SQLITE_DATABASE_PATH;
const ORIG_SECRET = process.env.GATEWAY_SECRET;
const ADMIN_KEY = "test-admin-key-123456";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-upstreams-route-"));
  process.env.SQLITE_DATABASE_PATH = join(dir, "test.db");
  process.env.GATEWAY_SECRET = "0123456789abcdef0123456789abcdef";
});

afterAll(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  if (ORIG_DB === undefined) delete process.env.SQLITE_DATABASE_PATH;
  else process.env.SQLITE_DATABASE_PATH = ORIG_DB;
  if (ORIG_SECRET === undefined) delete process.env.GATEWAY_SECRET;
  else process.env.GATEWAY_SECRET = ORIG_SECRET;
});

beforeEach(async () => {
  await initDatabase();
  await withSkipCache(async () => {
    await db.delete(tokenRecords);
    await db.delete(upstreamKeySealsTable);
    await db.delete(upstreamDeviceBindingsTable);
    await db.delete(upstreamKeysTable);
    await db.delete(upstreamsTable);
    await db.delete(devicesTable);
  });
  await deleteSetting("token_epoch").catch(() => {});
  await setAdminApiKey(ADMIN_KEY);
});

async function makeToken(): Promise<string> {
  const epoch = await getTokenEpoch();
  return signSessionToken(epoch, keyFingerprint(ADMIN_KEY), 60_000);
}

function req(url: string, method: string, token?: string, body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "content-type": "application/json", "x-api-key": token ?? "" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const PROXY = "https://user:pass@8.8.8.8:3128";
const PROXY2 = "https://1.1.1.1:8080";

describe("/api/admin/upstreams - proxy_url", () => {
  it("POST 加密落库：密文 ≠ 明文且可 decrypt 还原", async () => {
    const token = await makeToken();
    const res = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        enabledModels: ["gpt-4o"],
        proxyUrl: PROXY,
      })
    );
    expect(res.status).toBe(201);

    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up1"))
    );
    expect(rows).toHaveLength(1);
    const stored = rows[0]!.proxyUrlEncrypted as string;
    expect(stored).not.toBe(PROXY);
    expect(decryptSecret(stored)).toBe(PROXY);
  });

  it("POST 不带 proxyUrl 时落库 NULL", async () => {
    const token = await makeToken();
    const res = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up2",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      })
    );
    expect(res.status).toBe(201);
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up2"))
    );
    expect(rows[0]!.proxyUrlEncrypted).toBeNull();
  });

  it("POST 非法 proxyUrl 400（socks5/私网地址）", async () => {
    const token = await makeToken();
    for (const bad of ["socks5://proxy:1080", "http://127.0.0.1:8080", "http://192.168.1.1:3128"]) {
      const res = await LIST_POST(
        req("/api/admin/upstreams", "POST", token, {
          name: "up-bad",
          protocol: "openai",
          baseUrl: "https://8.8.8.8",
          proxyUrl: bad,
        })
      );
      expect(res.status).toBe(400);
    }
    const count = await withSkipCache(async () =>
      db.select({ id: upstreamsTable.id }).from(upstreamsTable)
    );
    expect(count).toHaveLength(0);
  });

  it("GET 列表返回 hasProxy/proxyDisplay 且不泄漏 userinfo", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        proxyUrl: PROXY,
      })
    );
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up2",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      })
    );
    const res = await LIST_GET(req("/api/admin/upstreams", "GET", token));
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: any[] };
    const body = JSON.stringify(data);
    expect(body).not.toContain("user:pass");
    expect(body).not.toContain(PROXY);
    const up1 = data.find((d) => d.name === "up1");
    const up2 = data.find((d) => d.name === "up2");
    expect(up1.hasProxy).toBe(true);
    expect(up1.proxyDisplay).toBe("https://8.8.8.8:3128");
    expect(up2.hasProxy).toBe(false);
    expect(up2.proxyDisplay).toBeNull();
    expect("proxyUrlEncrypted" in up1).toBe(false);
  });

  it("GET 单项返回脱敏字段且不泄漏凭据", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        proxyUrl: PROXY,
      })
    );
    const { data } = (await createRes.json()) as { data: { id: number } };
    const res = await ITEM_GET(
      req(`/api/admin/upstreams/${data.id}`, "GET", token),
      { params: { id: String(data.id) } }
    );
    expect(res.status).toBe(200);
    const item = await res.json();
    const body = JSON.stringify(item);
    expect(body).not.toContain("user:pass");
    expect(item.data.hasProxy).toBe(true);
    expect(item.data.proxyDisplay).toBe("https://8.8.8.8:3128");
    expect("proxyUrlEncrypted" in item.data).toBe(false);
  });

  it("PATCH 换代理：新值加密替换", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        proxyUrl: PROXY,
      })
    );
    const { data } = (await createRes.json()) as { data: { id: number } };
    const res = await PATCH(
      req(`/api/admin/upstreams/${data.id}`, "PATCH", token, { proxyUrl: PROXY2 }),
      { params: { id: String(data.id) } }
    );
    expect(res.status).toBe(200);
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.id, data.id))
    );
    expect(decryptSecret(rows[0]!.proxyUrlEncrypted as string)).toBe(PROXY2);
  });

  it("PATCH proxyUrl:null 清除代理", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        proxyUrl: PROXY,
      })
    );
    const { data } = (await createRes.json()) as { data: { id: number } };
    const res = await PATCH(
      req(`/api/admin/upstreams/${data.id}`, "PATCH", token, { proxyUrl: null }),
      { params: { id: String(data.id) } }
    );
    expect(res.status).toBe(200);
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.id, data.id))
    );
    expect(rows[0]!.proxyUrlEncrypted).toBeNull();
  });

  it("PATCH 省略 proxyUrl 字段时保持不变", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        proxyUrl: PROXY,
      })
    );
    const { data } = (await createRes.json()) as { data: { id: number } };
    const res = await PATCH(
      req(`/api/admin/upstreams/${data.id}`, "PATCH", token, { name: "up1-renamed" }),
      { params: { id: String(data.id) } }
    );
    expect(res.status).toBe(200);
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.id, data.id))
    );
    expect(decryptSecret(rows[0]!.proxyUrlEncrypted as string)).toBe(PROXY);
  });

  it("PATCH 非法 proxyUrl 400", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      })
    );
    const { data } = (await createRes.json()) as { data: { id: number } };
    const res = await PATCH(
      req(`/api/admin/upstreams/${data.id}`, "PATCH", token, {
        proxyUrl: "http://169.254.169.254:3128",
      }),
      { params: { id: String(data.id) } }
    );
    expect(res.status).toBe(400);
  });

  it("PATCH 其他字段更新不触碰 proxyUrl 密文", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        proxyUrl: PROXY,
      })
    );
    const { data } = (await createRes.json()) as { data: { id: number } };
    const before = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.id, data.id))
    );
    await PATCH(
      req(`/api/admin/upstreams/${data.id}`, "PATCH", token, { enabled: false }),
      { params: { id: String(data.id) } }
    );
    const after = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.id, data.id))
    );
    expect(after[0]!.proxyUrlEncrypted).toBe(before[0]!.proxyUrlEncrypted);
  });

  it("未认证 401", async () => {
    const res = await LIST_GET(req("/api/admin/upstreams", "GET"));
    expect(res.status).toBe(401);
    const res2 = await LIST_POST(
      req("/api/admin/upstreams", "POST", undefined, {
        name: "up1",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      })
    );
    expect(res2.status).toBe(401);
  });
});

describe("/api/admin/upstreams - list ordering", () => {
  it("disabled 的 upstream 排到列表末尾，enabled 内部按 priority 升序", async () => {
    const token = await makeToken();
    const create = async (name: string, priority: number, enabled: boolean) => {
      const res = await LIST_POST(
        req("/api/admin/upstreams", "POST", token, {
          name,
          protocol: "openai",
          baseUrl: "https://8.8.8.8",
          enabledModels: ["gpt-4o"],
          priority,
          enabled,
        })
      );
      expect(res.status).toBe(201);
    };
    await create("up-p5-enabled", 5, true);
    await create("up-p0-disabled", 0, false);
    await create("up-p3-enabled", 3, true);

    const res = await LIST_GET(req("/api/admin/upstreams", "GET", token));
    const names = ((await res.json()).data as { name: string }[]).map((u) => u.name);
    expect(names).toEqual(["up-p3-enabled", "up-p5-enabled", "up-p0-disabled"]);
  });
});

describe("/api/admin/upstreams - probe status", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setOutboundFetchImpl(null);
  });

  it("GET 列表返回 probe 字段：从未探测为 null，探测后带结果", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-probe",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        enabledModels: ["gpt-4o"],
      })
    );
    const { data: created } = (await createRes.json()) as { data: { id: number } };
    await withSkipCache(async () =>
      db.insert(upstreamKeysTable).values({
        upstreamId: created.id,
        apiKeyEncrypted: encryptSecret("sk-key-1"),
        enabled: 1,
      })
    );

    // 从未探测：null
    const list1 = await LIST_GET(req("/api/admin/upstreams", "GET", token));
    const row1 = (await list1.json()).data.find((u: { id: number }) => u.id === created.id);
    expect(row1.probe).toBeNull();

    // unhealthy + 探测成功 → probe 带结果
    setOutboundFetchImpl(vi.fn(async () =>
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      ));
    await healthTracker.markUnhealthy(created.id);
    await healthTracker.probeNow(created.id);

    const list2 = await LIST_GET(req("/api/admin/upstreams", "GET", token));
    const row2 = (await list2.json()).data.find((u: { id: number }) => u.id === created.id);
    expect(row2.probe.ok).toBe(true);
    expect(row2.probe.lastAt).toBeGreaterThan(0);
    expect(row2.probe.nextAt).toBeNull();
  });
});

describe("/api/admin/upstreams - header transforms", () => {
  const TRANSFORMS = [
    {
      id: "ht-aaaa0001",
      header: "x-opencode-session",
      value: "tt-${var.sessionId}",
      mode: "fill",
      enabled: true,
    },
    {
      id: "ht-aaaa0002",
      header: "x-opencode-client",
      value: "pi",
      mode: "override",
      enabled: false,
    },
  ];

  it("POST 带 headerTransforms 落库并 GET 列表返回解析数组", async () => {
    const token = await makeToken();
    const res = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-ht",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        headerTransforms: TRANSFORMS,
      }), { params: {} });
    expect(res.status).toBe(201);

    const list = await LIST_GET(req("/api/admin/upstreams", "GET", token), { params: {} });
    const json = await list.json();
    const row = json.data.find((u: { name: string }) => u.name === "up-ht");
    expect(row.headerTransforms).toEqual(TRANSFORMS);
  });

  it("POST header 名大写时落库归一为小写", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-ht2",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        headerTransforms: [
          { id: "ht-bbbb0001", header: "X-Custom-Header", value: "v", mode: "fill", enabled: true },
        ],
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-ht2"))
    );
    const stored = JSON.parse(rows[0]!.headerTransforms as string);
    expect(stored[0].header).toBe("x-custom-header");
  });

  it("POST 非法 headerTransforms 400（坏 header 名 / CRLF / 非法 mode）", async () => {
    const token = await makeToken();
    for (const bad of [
      [{ id: "ht-x", header: "bad header", value: "v", mode: "fill", enabled: true }],
      [{ id: "ht-x", header: "x-a", value: "a\r\nb", mode: "fill", enabled: true }],
      [{ id: "ht-x", header: "x-a", value: "v", mode: "set", enabled: true }],
      "not-an-array",
    ]) {
      const res = await LIST_POST(
        req("/api/admin/upstreams", "POST", token, {
          name: `up-bad-${Math.random().toString(36).slice(2, 8)}`,
          protocol: "openai",
          baseUrl: "https://8.8.8.8",
          headerTransforms: bad,
        }),
        { params: {} }
      );
      expect(res.status).toBe(400);
    }
  });

  it("PATCH 全量替换 headerTransforms，GET 单项返回新值", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-ht3",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        headerTransforms: TRANSFORMS,
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-ht3"))
    );
    const id = rows[0]!.id;

    const next = [
      { id: "ht-cccc0001", header: "x-new", value: "n", mode: "override", enabled: true },
    ];
    const patch = await PATCH(
      req(`/api/admin/upstreams/${id}`, "PATCH", token, { headerTransforms: next }),
      { params: { id: String(id) } }
    );
    expect(patch.status).toBe(200);

    const get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    const json = await get.json();
    expect(json.data.headerTransforms).toEqual(next);
    expect(json.data.headerTransforms).toHaveLength(1);
  });

  it("PATCH 省略 headerTransforms 时保持不变", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-ht4",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        headerTransforms: TRANSFORMS,
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-ht4"))
    );
    const id = rows[0]!.id;

    await PATCH(
      req(`/api/admin/upstreams/${id}`, "PATCH", token, { priority: 5 }),
      { params: { id: String(id) } }
    );
    const get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    const json = await get.json();
    expect(json.data.headerTransforms).toEqual(TRANSFORMS);
  });

  it("PATCH 非法 headerTransforms 400", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-ht5",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-ht5"))
    );
    const id = rows[0]!.id;

    const res = await PATCH(
      req(`/api/admin/upstreams/${id}`, "PATCH", token, {
        headerTransforms: [{ id: "ht-x", header: "bad header", value: "v", mode: "fill", enabled: true }],
      }),
      { params: { id: String(id) } }
    );
    expect(res.status).toBe(400);
  });

  it("POST 省略 headerTransforms 时默认空数组", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-ht6",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-ht6"))
    );
    expect(JSON.parse(rows[0]!.headerTransforms as string)).toEqual([]);
  });
});

describe("/api/admin/upstreams - probe config", () => {
  const PROBE = {
    path: "/v1/systemone",
    body: {
      model: "{{model}}",
      state: "hi",
      questions: { ok: { type: "noul", instructions: "Is this text non-empty?" } },
    },
  };

  it("POST 带 probeConfig 落库并 GET 返回解析对象", async () => {
    const token = await makeToken();
    const res = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-probe",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        probeConfig: PROBE,
      }), { params: {} });
    expect(res.status).toBe(201);

    const list = await LIST_GET(req("/api/admin/upstreams", "GET", token), { params: {} });
    const json = await list.json();
    const row = json.data.find((u: { name: string }) => u.name === "up-probe");
    expect(row.probeConfig).toEqual(PROBE);
  });

  it("POST 省略 probeConfig 时落库 NULL 且 GET 返回 null", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-probe-none",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-probe-none"))
    );
    expect(rows[0]!.probeConfig).toBeNull();

    const list = await LIST_GET(req("/api/admin/upstreams", "GET", token), { params: {} });
    const json = await list.json();
    const row = json.data.find((u: { name: string }) => u.name === "up-probe-none");
    expect(row.probeConfig).toBeNull();
  });

  it("POST 非法 probeConfig 400（绝对 URL / // 开头 / 逃逸 .. / 非对象 body）", async () => {
    const token = await makeToken();
    for (const path of ["https://evil.example/x", "//evil.example/x", "/../internal", ""]) {
      const res = await LIST_POST(
        req("/api/admin/upstreams", "POST", token, {
          name: `up-probe-bad-${Math.random().toString(36).slice(2, 8)}`,
          protocol: "openai",
          baseUrl: "https://8.8.8.8",
          probeConfig: { path, body: {} },
        }),
        { params: {} }
      );
      expect(res.status).toBe(400);
    }
    for (const body of [["x"], "y", 1]) {
      const res = await LIST_POST(
        req("/api/admin/upstreams", "POST", token, {
          name: `up-probe-bad-${Math.random().toString(36).slice(2, 8)}`,
          protocol: "openai",
          baseUrl: "https://8.8.8.8",
          probeConfig: { path: "/v1/x", body },
        }),
        { params: {} }
      );
      expect(res.status).toBe(400);
    }
  });

  it("PATCH 设置 probeConfig，GET 单项返回新值", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-probe-patch",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-probe-patch"))
    );
    const id = rows[0]!.id;

    const patch = await PATCH(
      req(`/api/admin/upstreams/${id}`, "PATCH", token, { probeConfig: PROBE }),
      { params: { id: String(id) } }
    );
    expect(patch.status).toBe(200);

    const get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    const json = await get.json();
    expect(json.data.probeConfig).toEqual(PROBE);
  });

  it("PATCH probeConfig:null 清除配置，省略时保持不变，非法值 400", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-probe-clear",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        probeConfig: PROBE,
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-probe-clear"))
    );
    const id = rows[0]!.id;

    const invalid = await PATCH(
      req(`/api/admin/upstreams/${id}`, "PATCH", token, {
        probeConfig: { path: "no-slash", body: {} },
      }),
      { params: { id: String(id) } }
    );
    expect(invalid.status).toBe(400);

    await PATCH(req(`/api/admin/upstreams/${id}`, "PATCH", token, { priority: 3 }), {
      params: { id: String(id) },
    });
    let get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    expect((await get.json()).data.probeConfig).toEqual(PROBE);

    await PATCH(req(`/api/admin/upstreams/${id}`, "PATCH", token, { probeConfig: null }), {
      params: { id: String(id) },
    });
    get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    expect((await get.json()).data.probeConfig).toBeNull();
  });
});

describe("/api/admin/upstreams - model probe configs", () => {
  const MPC = [
    { model: "text-embedding-3-large", path: "/v1/embeddings", body: { model: "{{model}}", input: "hi" } },
    { model: "jev-latest", path: "/v1/systemone", body: { model: "{{model}}", state: "hi" } },
  ];

  it("POST 带 modelProbeConfigs 落库并 GET 返回解析列表", async () => {
    const token = await makeToken();
    const res = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-mpc",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        modelProbeConfigs: MPC,
      }), { params: {} });
    expect(res.status).toBe(201);

    const list = await LIST_GET(req("/api/admin/upstreams", "GET", token), { params: {} });
    const json = await list.json();
    const row = json.data.find((u: { name: string }) => u.name === "up-mpc");
    expect(row.modelProbeConfigs).toEqual(MPC);
  });

  it("POST 省略 modelProbeConfigs 时落库 NULL 且 GET 返回 []", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-mpc-none",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-mpc-none"))
    );
    expect(rows[0]!.modelProbeConfigs).toBeNull();

    const list = await LIST_GET(req("/api/admin/upstreams", "GET", token), { params: {} });
    const json = await list.json();
    const row = json.data.find((u: { name: string }) => u.name === "up-mpc-none");
    expect(row.modelProbeConfigs).toEqual([]);
  });

  it("POST 非法 modelProbeConfigs 400（空 model / 逃逸 path / 重复 model / 非数组）", async () => {
    const token = await makeToken();
    const bad = [
      [{ model: "", path: "/v1/embeddings", body: {} }],
      [{ model: "m1", path: "/../internal", body: {} }],
      [MPC[0], MPC[0]],
      { model: "m1", path: "/v1/x", body: {} },
    ];
    for (const modelProbeConfigs of bad) {
      const res = await LIST_POST(
        req("/api/admin/upstreams", "POST", token, {
          name: `up-mpc-bad-${Math.random().toString(36).slice(2, 8)}`,
          protocol: "openai",
          baseUrl: "https://8.8.8.8",
          modelProbeConfigs,
        }), { params: {} }
      );
      expect(res.status).toBe(400);
    }
  });

  it("PATCH 全量替换 modelProbeConfigs，null 清除，省略保持不变", async () => {
    const token = await makeToken();
    await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-mpc-patch",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        modelProbeConfigs: MPC,
      }), { params: {} });
    const rows = await withSkipCache(async () =>
      db.select().from(upstreamsTable).where(eq(upstreamsTable.name, "up-mpc-patch"))
    );
    const id = rows[0]!.id;

    const next = [MPC[0]];
    await PATCH(req(`/api/admin/upstreams/${id}`, "PATCH", token, { modelProbeConfigs: next }), {
      params: { id: String(id) },
    });
    let get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    expect((await get.json()).data.modelProbeConfigs).toEqual(next);

    // 省略 → 保持不变
    await PATCH(req(`/api/admin/upstreams/${id}`, "PATCH", token, { priority: 3 }), {
      params: { id: String(id) },
    });
    get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    expect((await get.json()).data.modelProbeConfigs).toEqual(next);

    // null → 清除
    await PATCH(req(`/api/admin/upstreams/${id}`, "PATCH", token, { modelProbeConfigs: null }), {
      params: { id: String(id) },
    });
    get = await ITEM_GET(req(`/api/admin/upstreams/${id}`, "GET", token), {
      params: { id: String(id) },
    });
    expect((await get.json()).data.modelProbeConfigs).toEqual([]);
  });
});

describe("/api/admin/upstreams - device-only providers", () => {
  async function seedDevice(fingerprint: string, name: string) {
    const kp = generateDeviceKeypair();
    const rows = await withSkipCache(async () =>
      db
        .insert(devicesTable)
        .values({
          fingerprint,
          name,
          publicKey: kp.publicKey,
          createdAt: new Date().toISOString(),
        })
        .returning({ id: devicesTable.id })
    );
    return { id: Number(rows[0]!.id), publicKey: kp.publicKey, privateKeyPem: kp.privateKeyPem };
  }

  it("创建 device-only + 封密 key：host 不可解密，GET 只显示 sealed 标签，models 端点 400", async () => {
    const token = await makeToken();
    const dev = await seedDevice(`u-${"1".repeat(32)}`, "dev-a");
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-device-only",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        enabledModels: ["gpt-a"],
        deviceOnly: true,
        deviceIds: [dev.id],
      })
    );
    expect(createRes.status).toBe(201);
    const { data: created } = (await createRes.json()) as { data: { id: number; deviceOnly: number } };
    expect(created.deviceOnly).toBe(1);

    const keyRes = await KEY_POST(
      req(`/api/admin/upstreams/${created.id}/keys`, "POST", token, { apiKey: "sk-dev-secret" }),
      { params: { id: String(created.id) } }
    );
    expect(keyRes.status).toBe(201);
    const keyJson = (await keyRes.json()) as any;
    expect(keyJson.data.maskedKey).toBe("device-sealed ×1");

    const keyRows = await withSkipCache(async () =>
      db.select().from(upstreamKeysTable).where(eq(upstreamKeysTable.upstreamId, created.id))
    );
    expect(keyRows).toHaveLength(1);
    expect(() => decryptSecret(keyRows[0]!.apiKeyEncrypted)).toThrow();
    const seals = await withSkipCache(async () =>
      db.select().from(upstreamKeySealsTable)
    );
    expect(seals).toHaveLength(1);
    expect(
      openDeviceKey(seals[0]!.sealedKey, dev.privateKeyPem, {
        upstreamId: created.id,
        keyId: keyRows[0]!.id,
      })
    ).toBe("sk-dev-secret");

    const list = await (await LIST_GET(req("/api/admin/upstreams", "GET", token))).json() as any;
    const row = list.data.find((u: any) => u.id === created.id);
    expect(row.deviceOnly).toBe(true);
    expect(row.boundDevices.map((d: any) => d.id)).toEqual([dev.id]);
    expect(row.unrecoverable).toBe(false);

    const keysGet = await KEY_GET(
      req(`/api/admin/upstreams/${created.id}/keys`, "GET", token),
      { params: { id: String(created.id) } }
    );
    expect((await keysGet.json() as any).data[0].maskedKey).toBe("device-sealed ×1");

    const modelsRes = await MODELS_GET(
      req(`/api/admin/upstreams/${created.id}/models`, "GET", token),
      { params: { id: String(created.id) } }
    );
    expect(modelsRes.status).toBe(400);
  });

  it("新增绑定设备必须重输 keys；解绑最后一台后停用且不可再改", async () => {
    const token = await makeToken();
    const devA = await seedDevice(`u-${"2".repeat(32)}`, "dev-a");
    const devB = await seedDevice(`u-${"3".repeat(32)}`, "dev-b");
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-device-only-2",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        enabledModels: ["gpt-a"],
        deviceOnly: true,
        deviceIds: [devA.id],
      })
    );
    const { data: created } = (await createRes.json()) as { data: { id: number } };
    await KEY_POST(
      req(`/api/admin/upstreams/${created.id}/keys`, "POST", token, { apiKey: "sk-one" }),
      { params: { id: String(created.id) } }
    );

    // 加设备但不重输 keys → 400
    const bad = await PATCH(
      req(`/api/admin/upstreams/${created.id}`, "PATCH", token, {
        deviceIds: [devA.id, devB.id],
      }),
      { params: { id: String(created.id) } }
    );
    expect(bad.status).toBe(400);

    // 重输 keys → 成功，两设备各有一份封密，旧 key 被替换
    const ok = await PATCH(
      req(`/api/admin/upstreams/${created.id}`, "PATCH", token, {
        deviceIds: [devA.id, devB.id],
        keys: ["sk-two"],
      }),
      { params: { id: String(created.id) } }
    );
    expect(ok.status).toBe(200);
    const seals = await withSkipCache(async () => db.select().from(upstreamKeySealsTable));
    expect(seals).toHaveLength(2);
    const keys = await withSkipCache(async () =>
      db.select().from(upstreamKeysTable).where(eq(upstreamKeysTable.upstreamId, created.id))
    );
    expect(keys).toHaveLength(1);
    const sealForB = seals.find((s: any) => s.deviceId === devB.id)!;
    expect(
      openDeviceKey(sealForB.sealedKey, devB.privateKeyPem, {
        upstreamId: created.id,
        keyId: keys[0]!.id,
      })
    ).toBe("sk-two");

    // 解绑最后一台（只留 devA 再全解绑）→ 停用 + unrecoverable
    await PATCH(
      req(`/api/admin/upstreams/${created.id}`, "PATCH", token, { deviceIds: [devA.id] }),
      { params: { id: String(created.id) } }
    );
    const unbindLast = await PATCH(
      req(`/api/admin/upstreams/${created.id}`, "PATCH", token, { deviceIds: [] }),
      { params: { id: String(created.id) } }
    );
    expect(unbindLast.status).toBe(200);
    const list = await (await LIST_GET(req("/api/admin/upstreams", "GET", token))).json() as any;
    const row = list.data.find((u: any) => u.id === created.id);
    expect(row.enabled).toBe(false);
    expect(row.unrecoverable).toBe(true);

    const blocked = await PATCH(
      req(`/api/admin/upstreams/${created.id}`, "PATCH", token, { deviceIds: [devA.id] }),
      { params: { id: String(created.id) } }
    );
    expect(blocked.status).toBe(400);
  });

  it("普通 provider 可转 device-only（host 解密后重新封密），不可转回", async () => {
    const token = await makeToken();
    const dev = await seedDevice(`u-${"4".repeat(32)}`, "dev-x");
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-normal",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        enabledModels: ["gpt-a"],
      })
    );
    const { data: created } = (await createRes.json()) as { data: { id: number } };
    const keyRes = await KEY_POST(
      req(`/api/admin/upstreams/${created.id}/keys`, "POST", token, { apiKey: "sk-convert" }),
      { params: { id: String(created.id) } }
    );
    const keyId = (await keyRes.json() as any).data.id;

    const conv = await PATCH(
      req(`/api/admin/upstreams/${created.id}`, "PATCH", token, {
        deviceOnly: true,
        deviceIds: [dev.id],
      }),
      { params: { id: String(created.id) } }
    );
    expect(conv.status).toBe(200);
    const keys = await withSkipCache(async () =>
      db.select().from(upstreamKeysTable).where(eq(upstreamKeysTable.id, keyId))
    );
    expect(() => decryptSecret(keys[0]!.apiKeyEncrypted)).toThrow();
    const seals = await withSkipCache(async () => db.select().from(upstreamKeySealsTable));
    expect(
      openDeviceKey(seals[0]!.sealedKey, dev.privateKeyPem, {
        upstreamId: created.id,
        keyId,
      })
    ).toBe("sk-convert");

    const back = await PATCH(
      req(`/api/admin/upstreams/${created.id}`, "PATCH", token, { deviceOnly: false }),
      { params: { id: String(created.id) } }
    );
    expect(back.status).toBe(400);
  });
});

describe("/api/admin/upstreams - key counts", () => {
  it("GET 列表 keyCount 为全量、activeKeyCount 只数启用的 key", async () => {
    const token = await makeToken();
    const createRes = await LIST_POST(
      req("/api/admin/upstreams", "POST", token, {
        name: "up-keycount",
        protocol: "openai",
        baseUrl: "https://8.8.8.8",
        enabledModels: ["gpt-4o"],
      })
    );
    const { data: created } = (await createRes.json()) as { data: { id: number } };
    await withSkipCache(async () =>
      db.insert(upstreamKeysTable).values([
        { upstreamId: created.id, apiKeyEncrypted: encryptSecret("sk-a"), enabled: 1 },
        { upstreamId: created.id, apiKeyEncrypted: encryptSecret("sk-b"), enabled: 1 },
        { upstreamId: created.id, apiKeyEncrypted: encryptSecret("sk-c"), enabled: 0 },
      ])
    );

    const res = await LIST_GET(req("/api/admin/upstreams", "GET", token));
    const row = (await res.json()).data.find((u: { id: number }) => u.id === created.id);
    expect(row.keyCount).toBe(3);
    expect(row.activeKeyCount).toBe(2);
  });
});
