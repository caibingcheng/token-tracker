# relay / sub node

> 上级文档：`AGENTS.md`。改 relay（sub node）或 `/api/device/*` 前必读。
> 设计规格：`specs/relay-subnode.md`（本地文件，不入库）。

## 一句话

中心仍是唯一决策者（路由、鉴权、配额、健康、定价、写库）；relay 只是客户端的 base_url，把请求体**直接打给上游**，每请求向中心要一次执行计划（plan），结束时回报一次结果（report）。

```
agent ──(vk, base_url = relay)──► relay ──plan/report（≤8KB）──► center
                                     │
                                     └──(真实 upstream key)──► upstream
```

## 两个镜像

| 镜像 | entry | 内容 | 构建 |
|---|---|---|---|
| `token-tracker` | `src/server/index.ts` | bundle + `out/` + better-sqlite3 | `docker build .`（默认 target `runner`） |
| `token-tracker-relay` | `src/relay/main.ts` | **只有** `build/relay.js` | `docker build --target relay .` |

同一仓库、同一次 CI（`.github/workflows/docker.yml` 建两条并推 `-relay` 后缀的同一 tag）。

**relay 的 bundle 里不存在 DB / 认证 / proxy 代码** —— 由 `scripts/build-server.mjs` 的 esbuild plugin 在构建期拦（解析到 `@/lib/db`、`@/lib/auth`、`@/lib/gateway/proxy`、`@/lib/gateway/plan`、`@/lib/device`、`drizzle-orm`、`better-sqlite3` 等直接构建失败），CI 再断言一次产物里没有 `better-sqlite3` / `initDatabase`。

## 本地开发

```bash
npm run dev        # 中心：页面 :3000 + API :3001
npm run dev:relay  # relay：tsx watch src/relay/main.ts，默认 CENTER_URL=http://127.0.0.1:3001 / PORT=3010
```

- 改 `src/relay/**` 或它 import 的 `src/lib/gateway/*` 都会自动重启（tsx watch 跟 import 图）；按回车可强制重启
- 脚本的默认值（仅缺失时填充，已有 env 不覆盖）：`CENTER_URL` / `PORT=3010` / `HOSTNAME=127.0.0.1` / `RELAY_STATE_PATH=./data/relay.state.json` / `RELAY_DEVICE_NAME=dev-relay`；换端口用 `PORT=3011 npm run dev:relay`
- **自动剥离中心专用 env**（`SQLITE_DATABASE_PATH` / `ADMIN_API_KEY` / `GATEWAY_SECRET` / `LOCAL_ADMIN_BYPASS`）：否则同一个 shell 里为 `npm run dev` 导出的变量会让 relay 的启动自检（防误拉错镜像）直接 exit 1。这只是开发脚本的便利，生产镜像仍 fail-closed
- 首次跑：中心 `npm run dev` → relay 终端打印 `[relay] pair code XXXX-XXXX` → `http://localhost:3000/admin/devices` 输码授权 → 5s 内 `[relay] paired as "dev-relay"`，状态写 `data/relay.state.json`（gitignored）
- 本地上下游都在回环：relay→中心是 loopback（sync scope 直接放行）；**relay→本机伪上游（如 :4010）需 `ALLOW_PRIVATE_UPSTREAMS=true`**（本进程 env，不由中心下发）——dev 脚本已默认填入，只想验证 fail-closed 行为时 `ALLOW_PRIVATE_UPSTREAMS=false npm run dev:relay`。漏这一头的典型症状：客户端拿到 `502 {"error":{"message":"Upstream request failed","type":"upstream_error"}}`，relay 终端会打 `[relay] hop 0: private upstream blocked by local policy`，上游日志里**没有**这次请求
- 本脚本不产出 `build/relay.js`；「relay 不得 import DB/auth/proxy」由 `npm run build` 的 esbuild plugin 在构建期拦

### 用 fake upstream 联调（不起真实厂商 key）

```bash
npm run fake-upstream              # 默认 http://127.0.0.1:4010，三协议各 2 个 model + 6 个 key
npm run fake-upstream -- --port 4010 --config my-fake.json
npm run seed:fake-upstream         # 把这些上游写进中心（幂等；--with-broken 追加 401/503 故障项）
```

- 三协议端点：`POST /v1/chat/completions`（openai）、`POST /v1/messages`（anthropic）、`POST /v1beta/models/<model>:generateContent|:streamGenerateContent`（gemini）、`POST /v1/responses`（responses）；`GET /v1/models` / `GET /v1beta/models` 按 key 白名单过滤
- 多 key：各自的协议白名单（`protocols`）、model 白名单（`models`）、固定失败（`fail`）、首次失败（`failFirst`）、延迟（`latencyMs`）——用来手动复现 key 轮换 / failover / 健康标记
- 请求记录：`GET http://127.0.0.1:4010/__fake/requests`（key/model/body/status 全有），`POST /__fake/reset` 清空
- 把它配成一个 upstream（baseUrl = `http://127.0.0.1:4010`，key 用 `sk-fake-openai` 等），**relay→本机伪上游需要 `ALLOW_PRIVATE_UPSTREAMS=true`**（中心侧同样要开，因为 baseUrl 是私网地址）；懒得手填就跑 `npm run seed:fake-upstream`（写 4 条 upstream + key + vk `fake-host-demo`）
- 进程内用法（写测试时）：`const up = await createFakeUpstream({ keys, models })` → `up.url` / `up.requests` / `up.reset()` / `up.close()`，见 `src/dev/fake-upstream/server.ts`

## relay 入口与 env

只有 4 条数据/页面路由：`/v1/*`、`/v1beta/*`、`/raw/*`（透传）+ `/pair`（内联页），外加 `/pair/status`（页面自刷新数据源）与 `/icon.svg`、`/favicon.ico`（标签页图标，内联 SVG 常量——relay 镜像只 COPY `build/relay.js`，没有静态资源目录）。`/api/*` 一律 404 —— device 端点属于中心，relay 不做 sub node 互通。

| env | 必填 | 说明 |
|---|---|---|
| `CENTER_URL` | ✅ | 中心地址。非环回主机必须 https（除非 `ALLOW_PRIVATE_UPSTREAMS=true`），启动自检 fail-closed |
| `PORT` / `HOSTNAME` | — | 默认 `3000` / `127.0.0.1`（CLI 个人设备默认只听回环；Docker 镜像显式 `ENV HOSTNAME=0.0.0.0`，不受影响）。局域网使用时改 HOSTNAME |
| `GATEWAY_MAX_BODY_MB` | — | 默认 32，**允许比中心大**（body 不经中心）。启动后首次 plan 会按中心 `policy.centerMaxBodyMb` 打一行 warn/info |
| `RELAY_PAIR_PAGE` | — | `local`（默认：仅环回/私网来源可访问 `/pair`）\| `off`（只用 stdout）\| `on`（全部来源，需自知风险） |
| `RELAY_DEVICE_NAME` | — | 展示名，默认 `relay`（hostname 常含个人信息，故不默认用 hostname）。**只在首次配对时上报给中心**；之后中心改名以中心为准（plan 响应 `device.name` 下发，relay 只存内存） |
| `RELAY_STATE_PATH` | — | 解析优先级：env > **存量 `./data/relay.state.json`**（存在则沿用）> OS 用户配置目录 `~/.config/token-tracker-relay/`（Windows `%APPDATA%\token-tracker-relay\`；CLI 场景状态不跟 cwd 走）。**relay 镜像已 `ENV RELAY_STATE_PATH=/app/data/relay.state.json`**：容器里不设也落挂载点，只有挂载点不是 `/app/data` 时才需要覆盖 |
| `ALLOW_PRIVATE_UPSTREAMS` | — | 允许私网/环回上游与明文 http 中心（内网自建部署） |

### Docker 卷与属主

`/app/data` 是容器里唯一需要持久化的路径（只有 `relay.state.json`）。镜像 `USER node`（固定 uid 1000，relay stage 不带 `PUID/PGID`），所以 bind mount 的宿主目录必须对 uid 1000 可写，否则启动即 `EACCES: permission denied, open '/app/data/relay.state.json'`（常见于 NAS 上 Docker 自动建的 root 属主目录）。解法任选：宿主目录 `chown` 到 1000、本就归 1000、或权限放开；不想管属主就用 named volume（首次挂载继承镜像内 `/app/data` 的属主）。

### CLI 运行（个人设备，不经 Docker）

```bash
npm run build && node build/relay.js \
  --center https://your-center.example.com \
  --host 0.0.0.0 --port 3001        # 局域网使用时放开监听（默认 127.0.0.1:3000）
```

仅需要 Node ≥22（bundle 无原生模块）。长选项与 env 一一映射：`--center`/`--host`/`--port`/
`--state`/`--name`/`--pair-page`/`--allow-private-upstreams`/`--allow-vk-non-loopback`（→ CENTER_URL / HOSTNAME / PORT /
RELAY_STATE_PATH / RELAY_DEVICE_NAME / RELAY_PAIR_PAGE / ALLOW_PRIVATE_UPSTREAMS / RELAY_ALLOW_VK_NON_LOOPBACK），支持
`--flag value` 与 `--flag=value`，`--help` 打印用法；flag 覆盖 env，env 覆盖默认值。

### 版本号

两个版本，语义不同（`src/relay/version.ts`）：`RELAY_VERSION`（wire 协议版本，plan 请求带它做
426 协商，升协议才 bump）与 `RELAY_BUILD`（发布版本，构建期由 esbuild define 注入 CI 的
`APP_VERSION`＝git tag；tsx/本地无注入时为 `dev`）。展示位：启动日志、`GET /`、`/pair` 页与
`/pair/status` 的 `build` 字段。**不要把 build 版本拼进 relayVersion**——`isVersionAtLeast` 只认 3 段数字。

启动自检（§13.1）会拒绝以下情况：出现中心专用 env（`SQLITE_DATABASE_PATH` / `ADMIN_API_KEY` / `LOCAL_ADMIN_BYPASS` / `GATEWAY_SECRET`）、缺 `CENTER_URL`、`CENTER_URL` 非 http(s)、公网明文 http。

### 桌面 app（Electron 托盘，`desktop/`）

`desktop/` 是**独立 npm 子包**（自己的 `package.json` / `package-lock.json`，不进主仓依赖树），把 `build/relay.js` 当资源打包：托盘菜单（启动 / 停止 / Reauth / Copy Base URL / Open `/pair` / Settings）+ 一个设置窗口。**只包 relay**（不打包中心的 `build/server.js`）：Windows 出 `nsis` exe，Linux 出 `deb`。

| 能力 | 实现 |
|---|---|
| 子进程 | `fork(relay.js)`（Electron 下自动 `ELECTRON_RUN_AS_NODE`），env 只传 `CENTER_URL` / `HOSTNAME=127.0.0.1` / `PORT`（默认 **11333**）/ `RELAY_STATE_PATH`（userData）/ `RELAY_DEVICE_NAME` / `RELAY_PAIR_PAGE=local`；中心专用 env 由 `desktop/src/core.js` 的 `relayEnv()` 剥掉 |
| 监听地址 | 桌面壳**只监听回环**，不提供切非回环的开关；`normalizeConfig()` 忽略旧 `config.json` 里的 `allowNonLoopback`（升级即收敛回 `127.0.0.1`） |
| 内网 http 中心 | `CENTER_URL` 的 host 是环回/内网字面量（`localhost` / `*.local` / `127.x` / `10.x` / `172.16-31.x` / `192.168.x` / `100.64-127.x` / `::1` / `fc|fd` / `fe80:`）时，`relayEnv()` 自动设 `ALLOW_PRIVATE_UPSTREAMS=true`——relay 的启动自检（`assertRelayEnv`）与出站守卫（`scope: sync`）都要它才放行内网 http 中心；公网 host 的明文 http 仍被拒。副作用：同一开关也允许内网 upstream。域名中心需自行设 env |
| 停止 | 先 IPC `{type:"relay-shutdown"}` 让 relay 自己关服务器（`src/relay/main.ts`），3s 未退才 `proc.kill()`——Windows 上 `SIGTERM` 是 `TerminateProcess` 硬杀 |
| Reauth | 清掉 `relay.state.json` 的 `deviceToken` / `pairedAt`（fingerprint / 私钥保留）后重启 → 中心按 reauth 复用同一设备行 |
| 配对码 / 状态 | 轮询本机 `GET /pair/status`（与 `/pair` 页同一份 `pairView()`）；未配对时设置页把 code 大字摆出来 + `Copy code`（IPC `relay:copyPairCode` 再问一次 `/pair/status`，拿不到就报 No pending pair code）；relay 日志 tail 进设置页 |
| 开机自启 | Windows `app.setLoginItemSettings`（查询必须传与设置同一组 `{path, args}`，否则永远查回 false）；Linux 写 `~/.config/autostart/token-tracker-relay.desktop`；均带 `--hidden` 不弹窗 |
| 配置存储 | `userData/config.json`：vk 用 `safeStorage` 加密（Windows DPAPI / Linux libsecret），钥匙串不可用时才回退 0600 明文 + UI 警告 |
| pair token / 私钥 | 仍由 relay 写 `userData/relay.state.json`（0600；Windows 靠 `%APPDATA%` 用户 ACL，Linux 靠 0700 目录） |
| 窗口行为 | 关窗只隐藏、托盘常驻；托盘 Quit 才停 relay 并退出（单实例锁） |
| 复制给 Agent | `Copy For Agent`（IPC `relay:copyAgent`）写一份 BYOK 接入说明到剪贴板：Base URL（OpenAI 用 `{baseUrl}/v1`、Anthropic/Gemini 用 `{baseUrl}`）、该填的 key（配了 vk → 明文 `vk-xxx`；没配 → “填中心建的虚拟 key” + 命令里 `<your-key>` 占位）、1) `GET /v1/models` 取模型列表、2) `POST /v1/chat/completions` 测试请求、验收标准（正常 JSON，非 401/404）。vk 明文只在主进程拼文本，不回传 renderer |
| 任意 key 兼容（relay 侧，不在 UI 提示） | 客户端必填 key 的 agent 可以随便填：带无效 key → 中心回 401 `invalid_api_key` → relay 用配置的 vk 重试一次（`src/relay/main.ts`）。没配 vk 时不行（会直接 401，客户端得带中心建的有效 vk）。`Copy For Agent` 只给真实 key，不写“随便填” |
| YAML 配置 tab | 设置页两个 tab（界面配置 / YAML），共用底部 Save。YAML 解析在 `desktop/src/renderer/yaml-config.js`（UMD 极简解析：单层 `key: value`、忽略空行/`#` 注释/引号，只允许 `centerUrl`/`deviceName`/`port`/`vk`/`locale`/`autostart`；`autostart` 收 true/false/yes/no/on/off/1/0）。**替换原则**：只把出现过的字段合到当前已保存配置上，没写的保持现状（`vk:` 空值 = 清空；不写 `vk` 行 = 不改）。Save 先本地校验（语法/未知字段/port/locale/boolean），过了再走 `config:save`（主进程 `normalizeConfig` 又验一次，失败停留 YAML 并提示），成功才写盘、回 UI tab 并刷新表单。`autostart` 不进 `config.json`，走 `autostart:set`（`app.setLoginItemSettings` / Linux autostart 文件）；YAML 里只有 `autostart` 时不调 `config:save`，不会白白重启 relay。切到 YAML tab 时用当前配置生成模板，**不包含 vk 明文**（要换手填） |
| 多语言 | `desktop/src/renderer/i18n.js`（UMD 字典，en/zh，无依赖）：偏好 `auto/en/zh` 存 `config.json` 的 `locale`（默认 auto），生效值 = 显式偏好 或 系统 `app.getLocale()`（`zh*` → zh，其余 en）。设置页下拉切换 → IPC `locale:set`（单独的 handler，不走 `config:save`，不会重启 relay）→ 主进程重建托盘菜单 + 回传 state，renderer `data-i18n` 静态文案与动态状态一起换。`normalizeConfig` 报错带 `code`，renderer 用 `errorText()` 查字典 |

```powershell
cd desktop; npm ci
npm start            # 先跑 ../scripts/build-server.mjs 产出 build/relay.js，再 electron .
npm run dist:win     # Windows nsis exe（assets/icon.ico）
npm run dist:linux   # Linux deb
npm test             # node --test：core.js 纯逻辑（配置校验 / env / 自启条目）
```

**CI 出包**：`.github/workflows/desktop.yml`——tag `v*.*.*` 或手动 `workflow_dispatch` → 两个 runner（`windows-latest` / `ubuntu-latest`）各自 `npm ci`（主仓 + desktop）→ `dist:win` / `dist:linux` → artifact `token-tracker-relay-windows`（`.exe`）/ `token-tracker-relay-linux`（`.deb`）。安装包未签名（Windows SmartScreen 首次会拦）。

**vk 兜底（relay 侧 `src/relay/vk-config.ts`）**：客户端 header 带 key 时按客户端走；没带 key，或中心对客户端 key 回 401 `invalid_api_key`（dummy key / 已被删的 vk）时，用配置的 vk 重试一次（会话指纹用该 vk 的指纹经 `rebaseSessionFingerprint()` 重算，粘性与直连同 vk 一致）。Docker/CLI 方式没有注入通道，vk 兜底只在桌面 app 里可用。

**凭证不进 env / 命令行**（`ps` 与 `/proc/PID/environ` 可读）：桌面端 fork 后经 IPC `child.send({type:"relay-config", vk})` 注入，relay 只保留 `sha256(vk)` 指纹，明文不落盘、不长期留内存。

**监听限制**：配了 vk 的 relay 默认必须监听回环（`vkHostAllowed()`）。桌面壳恒为回环（无开关）；只有 CLI / Docker 的 relay 才可能监听 `0.0.0.0`，需显式 `RELAY_ALLOW_VK_NON_LOOPBACK=true`，relay 侧收到违反策略的注入会丢弃并报错（fail-closed）。

未做：桌面 app 未签名（首次运行有 Windows SmartScreen 提示）；未配 macOS 打包。

## 配对（RFC 8628）

1. relay 首次启动生成 X25519 密钥对 + `fingerprint`（`u-` + 32 hex）写 `data/relay.state.json`（0600）。
2. `POST /api/device/pair/start` → 中心生成 **8 位码**（`ABCD-EFGH`，字符集排除 `0 O I 1`，TTL 600s，只存 sha256），relay 打印 `[relay] pair code …`（也可看 `/pair` 页）。
3. 管理员在中心 **Admin → Devices** 输 8 位码（一码一格）→ **Authorize** → 弹窗显示身份（name / fingerprint / IP / 码到期时间）→ 再次确认后才授权。
   - **只能输码**：待授权列表（`pairingId` 快捷通道）已删除 —— 那个列表会让任意人靠发起配对把条目推进管理面（展示面/骚扰面）。码只在 relay 的日志与 `/pair` 页上。
   - **授权前必须核对身份**：`POST /api/device/pair/lookup`（会话态、不消费码）拿到码对应的 device 身份，弹窗里展示 name / fingerprint / IP / 码到期时间；核对不上就取消，码 10min 后自行过期。
   - 授权后该设备以 `pending` 出现，relay 下一次 poll 拿到 token 后自动变 `active`（页面 15s 自刷一次，不用手动刷）。
   - **改名以中心为准**：`PATCH /api/admin/devices/:id` 改完不用重启 relay —— 下一次 plan 响应的 `device.name` 就会带回新名（relay 只存内存并更新 `/pair` 页），没有任何心跳/长轮询。
4. relay 按 `interval`（5s，`slow_down` 会翻倍至 30s）轮询 `POST /api/device/pair/poll`，取到 `dt-` token 后落盘，配对页上的码立即消失。
5. `fingerprint` 命中已有 device 行 → **reauth**：复用同一 `device_id`（历史记录不断链），只换 token。
6. **`/pair` 页自己会刷新**：页面查 `GET /pair/status`（同一份 `pairView()`，不含 token/私钥），**只有结构性派生值变化时** `location.reload()` —— 待授权→已配对、中心改名、码出现/消失、错误变化。**Last plan 与 RTT 是请求级实时值，每轮就地改文本（不整页重渲染）**，否则会一直闪。频率：配对中 2s，已配对/已失败 5s。浏览器侧轮询，relay 进程里没有新 timer。

`/pair` 页展示白名单：码（仅 pending）、设备名（HTML 转义）、fingerprint 前 8 位、`scheme://host`、最近一次 plan 结果（状态码）、最近一次延迟（四 kind：`e2e` / `up` / `plan` / `report`，`latestRtt()` 取与上报同源的内存采样，不额外测量；其中**只有 `plan`/`report` 上报中心**，首字节类仅本页可见；无样本 `—`）。**永不**展示 device token / 私钥 / vk / upstream key。

## 数据面

| 端点 | 认证 | 说明 |
|---|---|---|
| `POST /api/device/plan` | device token | 一次请求一次计划（不跨请求缓存：配额必须请求前判，body 只在 relay 手上） |
| `POST /api/device/report` | device token | 结束回报；幂等（重复回报只生效一次），`planId` 不存在或 device 不匹配 → 404 |

- **决策全在 `src/lib/gateway/plan.ts` 的 `buildPlan()`**，与 `proxy.ts` 的链组装**刻意不共用代码**，一致性由 `plan.contract.test.ts` 用 `proxy.ts` 当 oracle 保证（同一份 fixture 跑两条路径，比较真实尝试序列）。
- **hop = (upstream, key)**，每个 hop 带一个 `keyLease`（`src/lib/gateway/lease.ts`）：X25519 ECDH + HKDF(planId) + AES-256-GCM，AAD 绑定 `planId|upstreamId|keyId`，TTL 60s（relay 允许 ±120s 漂移）。中心只存 device 公钥，不存在能解开全部 lease 的对称密钥。
- **hop 字段语义**（relay 不写策略 if，只读字段）：`continueOn` 决定「还能不能继续试」（429/5xx/网络 → 同 key 重试；401 → 换 key；403/404 → 见 `skipSiblingsOn`；其他 4xx → 直接透传并终止全链）、`skipSiblingsOn = ["403","404"]`（跳过该 upstream 剩余 key，与直连的 upstream 级判定一致）、`passthrough`（`last-4xx` / `last-business`）决定全链耗尽时透传哪份保留响应，并附一条零 token 的 `no_usage` 记录。
- **所有 upstream key 都是通用 key**：直连、relay、探活、分类器、`fetch-models` 共用同一份链（按 id 升序）。曾经的 per-device key（`upstream_keys.device_id`）已移除 —— 它只在「多台 relay 各用不同账号」时有用，代价是多一套过滤/排序 + 删除设备后遗留孤儿 key。
- **写库素材以中心为准**：`device_plans` 行在 plan 时定下 `realModel` / `session_id` / `record_session_id` / `request_model` / `user_agent` / `endpoint_kind`（`'embeddings'` \| `'rerank'` \| NULL，按内层 path 派生），report 只回 `hopIndex`。
- **会话指纹在 relay 本地算**：`prepare.ts` 用 `computeSessionId(extractSessionInput(...))` 算好 64 位 sha256 再上送 `sessionFingerprint`（plan 请求不再携带 system / 首条 user 明文）。隔离项用 **vk 指纹**（`virtualKeyFingerprint(token)`，relay 唯一知道的 vk 身份）而不是中心的数值 vk id —— 两者都稳定且唯一，只是取值不同：同一 vk 混用直连与 relay 时两条入口的 `session_id` 不相等，粘性不跨入口共享（可接受）。中心用 `normalizeSessionFingerprint()` 只接受 sha256 hex，否则回退按旧字段 `sessionInput` 自算（弱匹配）。
- **usage 口径与直连对齐（relay 侧两件事，缺一个就大量 `no_usage`）**：
  1. plan 下发 `injectIncludeUsage`（`resolveBodyDirectives()`，`src/lib/gateway/plan.ts`）→ `prepare.ts` 的 `ensureIncludeUsage()` 对 `POST /v1/chat/completions` + `stream === true` **注入 `stream_options.include_usage: true`**（客户端已显式设置则原样保留）。**决策在中心、relay 只应用**；字段可缺（弱匹配）：旧中心不下发时 relay 本地按同一条规则兜底。不注入时第三方中转多半不在流里发 usage chunk。
  2. `executor.ts` 在成功但解析不到 usage 时**按请求 body 估 input（`estimatedInputTokens`）+ 响应文本估 output**（流式用 `StreamUsageExtractor.contentTokens` 的流内字符累计，非流式 `estimateOutputTokens`），report 带 `usage.estimated: true`，中心据此写 `status='estimated'`；合计为 0 才落 `no_usage`。中断（`client_aborted` / `stream_interrupted`）不估算，但**仍上报**已解析到的 usage 或零 token（中心写一条带中断 status 的行，与直连 `toRecordUsage(parsed, meta, interruptStatus)` 同口径）。
  3. **「响应完整后再断开」不算 `client_aborted`**：`executor.ts` 用 `responseComplete || extractor.sawTerminal`（与直连 `isAbortAfterComplete` 同形）。客户端拿到 `[DONE]` 就挂断是常态，少了这层会把正常收尾记成中断并丢掉这条 usage。
- **`/raw` 裸透传的协议口径**：`prepare.ts` 先用 `stripRawPassthroughPrefix()`（已从 `proxy.ts` 搬到 `url-utils.ts`，中心/relay 单一实现）剥前缀，协议检测 / model 提取 / usage 解析全在内层 path 上做——否则 `/raw` 上的 anthropic、gemini 端点会被当成 openai，解析与估算口径双双错位。method 白名单也与直连对齐（只 POST/PUT/PATCH，`GET …/models` 与 `/v1/responses/{id}` 系列例外，其余 405）。
- **健康标记分 mode**（`src/lib/device/report.ts`）：router 的 403(json)/404 → model 级；403 html（边缘拦截）与 429/5xx 不标记；`responses-create` 的 403/404 不标记；`responses-subresource` 的 403/404 零标记；401/网络 → 同 upstream 全 key 覆盖才 `markUnhealthy`；`winner` → `markHealthy` + `markModelHealthy`。
- **配额**：`checkQuota` 用量 = DB 聚合 + 中心在途 + **relay 预留**（`device_plans` 未上报且未过期的 `reserved_token/rpm`，见 `quota-db.ts`）。预留 TTL 10 分钟，每 60s 惰性清扫（`maybeSweep`，plan/report 请求时触发，不额外建 timer）；未上报就过期的行计入 `relay_gap_count`（`GET /api/admin/devices/stats` 可见）。**`mode='models'` 不建 plan 行**（`plan/route.ts`）：relay 拿到 `modelsSnapshot` 就回、永不 report，建行只会把每次 `GET /models` 记成一次假泄漏，也会虚高 `plansLastMinute`。
- **responses 子资源**（`/v1/responses/{id}…`）与 `GET */models` 由 plan 分别给出「全 openai upstream 无状态遍历链」与「模型快照」，relay 本地返回，不需要 307 回中心。
- **内存红线（流式不能漏出站 abort 监听器）**：入站的 `request.signal` 是长寿命的（请求结束也不 abort），而 undici 的 `requestFinalizer` 会把 `{signal, abort}` 当**强引用持有值**钉住到请求被回收为止。往这个 signal 上挂的监听器闭包一旦留着（旧版 `executor.ts` 就这么干），闭包里的 `prepared`（含 1.5MB+ 请求体）与整个 `ExecuteOptions` 就永远不可回收：RSS 按请求体大小线性涨（实测 1000 条请求 = 3GB，且 GC 不回），堆却很小，最后任意大 `JSON.parse` 撞上 `--max-old-space-size` 报 OOM。**规则：挂到 `opts.request.signal` 上的监听器必须在 `pump().finally()` 与 `cancel()` 里 `removeEventListener`**（`detachAbort()`）。

## 链路延迟（relay ⇄ center RTT 与首字节）

四个 `kind`，都在 `src/relay/latency.ts` 的同一份 5h × 1min 内存桶里聚合。**只有前两个上报给中心**，首字节类只在 relay 本地 `/pair` 页可见（中心只关心 host↔relay 这段链路）：

| kind | 起点 | 终点 | 上报 | 含义 |
|---|---|---|---|---|
| `plan` | `postCenter()` 发出 plan | 中心响应头到达 | ✅ | 一次 plan 往返（含中心 `buildPlan()` + lease seal） |
| `report` | `postCenter()` 发出 report | 中心响应头到达 | ✅ | 回执链路（滞后一轮上报） |
| `upstream` | `executor.ts` 的 `attemptStartedAt`（`outboundFetch` 调用前） | 响应头到达 | ❌ | 真实 upstream 首字节（不含 plan、不含客户端上传） |
| `e2e` | `main.ts` `handleProxy()` 入口 `receivedAt` | 响应头到达 | ❌ | **客户端感知的首字节**（含客户端上传 body + plan 往返 + 转发） |

- **只统计最终交给客户端的那个响应**：换 hop 的失败尝试只进 report 的 `failures`，不产生延迟样本。retained 兜底透传（全链耗尽后回放最后一份 4xx）也不采样——那份 headers 在若干跳之前就到了，算进来是个无意义的数。因此恒有 `e2e ≥ upstream + plan`，差值就是「花在等中心/换 hop 上」的部分。**已知例外**：非流式 2xx 之后的整包读体超限/中断会给客户端回 502，但样本已按上游响应头时刻记下（极罕见；`e2e` 会略微偏高，不为可观测性指标加状态位）。
- **终点是响应头，不是首个内容 chunk**：后者已有 `token_records.ttft_ms`（流式才有），两者不能直接比——上游「先发头再憋内容」在 `ttft_ms − upstream` 上才看得出来。
- **与 `latency_ms` / `ttft_ms` 的口径差异（有意保留）**：那两列的 relay 版本起点在 **plan 之后**（`executor.ts` 的 `startTime`），所以历史行里 relay 的 `ttft_ms` 天然比直连少一次 plan RTT；`e2e` 不参与那张表，也不改那两列的起点（改会让历史数据失去可比性）。
- **采样点**：`plan`/`report` 在 `plan-client.postCenter()`，`pair/*` 不记；`upstream`/`e2e` 在 `executor.ts` 的 `sampleFirstReply()`（2xx 返回与 4xx 直接透传两处）。
- **聚合**：relay 进程内 5h × 1min 桶（`src/relay/latency.ts`，300 桶/kind，纯内存，重启清零）。桶内只存 `count / sumMs / maxMs / lastMs` —— **原始样本不出 relay**。超时（15s fetch timeout throws）、负值、非有限值，以及超过窗口长度（5h，时钟跳变）的离谱值均不计。
- **上报**：`rttSnapshot()` 默认只取 `REPORTED_RTT_KINDS = ["plan", "report"]`（首字节类进快照也会被中心白名单丢弃，所以干脆不发），每次 report 带 `centerRtt = [上一分钟已闭合桶, 当前分钟实时桶] × 2 kind`（无样本的 kind 不占位，正常 ≤4 项）。report 自己的 RTT 只能在响应回来后才知道，所以它总在**下一次** report 里才被带上去（最后一次若之后无请求就留在内存里过时失效）；plan 无滞后。无流量 → 空数组，中心不写行。
- **落库**：中心 `device_latency_buckets` 覆盖写（主键 device_id+kind+bucket_start），report 重试重传幂等；解析逐条自校验（kind 白名单、分钟对齐、5h 窗口内、count/sum/max 自洽、单样本 60s 上限），非法项静默丢弃，绝不让 RTT 数据让一次成功的 report 失败。中心侧实现未因首字节指标改动 —— **旧中心 / 新 relay、新中心 / 旧 relay 都成立，不需要同批升级**。
- **展示**：`/admin/devices` 的 `RTT (5h)` 列不变（plan 的 `latest/avg/max` + tooltip 里的 report）；首字节类不上报，所以**中心侧看不到**。要看首字节就看 relay 自己的 `/pair` 页。
- **relay 侧即时可见**：`/pair` 页的 `Latency` 行（`latestRtt(kind)` = 最新桶的 `lastMs`，5s 自刷，顺序 `e2e · up · plan · report`），不额外测量。**`report` 长期是 `—` 只有一种含义：窗口内没有任何一次 report 拿到响应**——请求卡在取上游响应时走不到 `finish()`，也就不会发 report。它与 `relay_gap_count` 同时增长时，去看下一节的「首字节超时」。
- **`e2e` / `upstream` 长期是 `—`** 只有一种含义：窗口内没有任何一次请求拿到上游响应头（全链失败 / 客户端全部中断）。这时先看 `relay_gap_count`，再看 hop 日志的 `timeout`。

## 首字节超时（响应头之前）

流式 hop 的 `timeoutMs` 是 `null`（流式响应总时长不可限），而 `pump()` 的空闲超时只在**收到响应头之后**生效——「TCP 连上了但一个字节都不回」这段空档历史上只能落到 undici 的 `headersTimeout` 默认值 **300s**：期间客户端收不到任何字节，请求也走不到 `finish()`（无 report → report RTT 一直是 `—`；plan 10min 后过期 → `relay_gap_count` 增长）。注意另一个同源偏差：即使拿到了头，`policy.streamIdleTimeoutMinutes`（默认 30min）也**不会真的生效**，undici 的 `bodyTimeout` 300s 会先抛出 `BodyTimeoutError`——所以流式 chunk 间隔的实际上限也是 5min，且被记为 `stream_interrupted` 而不是空闲超时。

- `proxy-dispatcher.ts` 的 `OUTBOUND_HEADERS_TIMEOUT_MS = 120_000` 注入到直连 Agent / sync Agent / ProxyAgent，把这段压到 2 分钟内（中心直连同样受益）。非流式的 60s `AbortSignal` 先于它触发，不受影响。
- `executor.ts` 把 `TimeoutError` / `HeadersTimeoutError` / `BodyTimeoutError` 统一归 `cause: "timeout"`（以前只认第一个，`HeadersTimeoutError` 落到 `network` 又因 plan 的 `continueOn` 含 `network` 而同 key 再等一轮，卡顿时长翻倍），并规定 **timeout 不重试同一个 key**：直接换下一个 hop；要不要继续试后续 hop 仍由 plan 的 `continueOn` 决定。
- 每个失败的 hop 尝试打一行 `[relay] rid=X hop N upX #a/r: <status|cause> (Xms)`（不含 URL / key / body）。卡顿期间 relay 日志不再是一片空白。
- **plan 阶段的慢**：`SLOW_PLAN_WARN_MS = 2s`，`requestPlan()` 超过它打一行 `[relay] rid=X slow plan: 4821ms status=200 (model gpt-x, stream yes)`——否则「客户端先卡住、hop 日志却安静」的空档（慢在中心侧）在日志里看不到。plan 失败行也带上了耗时。
- **探针**（`STALL_WARN_INTERVAL_MS` = 60s，最多 20 行）：请求超过 1min 仍未走到 `finish()` 时，每分钟打一行带 stage 的日志；收尾时若超过探针阀值再补一行慢请求总账。它**不改行为**，只让「无限期不结束」现形：

  ```
  [relay] rid=q3 still running after 2m (in flight 4, oldest 2m): waiting-headers hop 0 up1 attempt 1/2 (plan 3f2a1b7c)
  [relay] rid=q7 still running after 6m (in flight 4, oldest 6m): streaming hop 0 up1 chunks=41 content=0 (plan 3f2a1b7c)
  [relay] rid=q7 slow request: 372s total, status=ok
  ```

  `stage` 取值：`waiting-headers`（等响应头，就是上面那个空档）/ `streaming` / `buffering`（非流式整包）/ `reading-error-body` / `passthrough`。`chunks` 与 `content` 是判「上游只发 SSE 心跳」与「真在吐内容」的关键：**`chunks` 涨而 `content` 不动 = 只有心跳/注释帧**，`bodyTimeout` 与 pump 的空闲计时器都不会触发，请求会无限期抱着连接不放。`in flight N, oldest Xs` 来自 `executor.ts` 的模块级登记表（`finish()` 与抛错路径都会销账），用于看**幽灵请求堆积**：`in flight` 持续不降 = 客户端已放弃但 relay 还在抱着连接。
- **请求关联 id**：`main.ts` 每个入站请求分配一个进程内递增的 `rid`（base36），贯穿 plan / hop / 探针 / 慢请求四类日志行；report 失败日志用 `planId`（两者在同一批日志里可互查）。
- **日志量**：正常请求 0 行；失败 hop 每尝试 1 行（单请求上限 ≈ keys×retries）；卡顿请求封顶 20 行。不设全局限速——全局限流会把「到底几个在卡」这个关键信息吃掉，要数就用 `docker logs --since 1m | grep -c "still running"`。
- 已知限制：同一 upstream 有多个 key 时仍会逐个 hop 试（每个各有一次 120s 上限）；要「一次超时就跳过该 upstream 的剩余 key」，需要 plan 侧下发类似 `skipSiblingsOn` 的超时语义。

## 版本协商（弱匹配）

plan 请求带 `relayVersion`，中心维护 `MIN_RELAY_VERSION`（`src/routes/api/device/plan/route.ts`）；过低 → **426 `relay_too_old`**（客户端可见，提示升级 relay）。反向（中心旧、relay 新）由 relay 在 plan 收到 404 / 未知字段时提示「中心未升级」。

**弱匹配原则：只锁底线，不锁逐版本一致**——

- `MIN_RELAY_VERSION` 只在**破坏性协议变更**时 bump：字段改名、语义翻转、旧的必填能力移除。新增字段（如 policy/response buffer 上限）不 bump；
- relay 比 MIN 新：直接放行（`isVersionAtLeast` 只判下限）；中心比 relay 新：多出的字段 relay 忽略，少发的字段 relay 兜底可用——plan/hop/policy 字段在 `plan-client.ts` 全部可缺省，executor 用 `normalizeHop` 补默认（continueOn/skipSiblingsOn 同标准路由语义、retries=2、passthrough=null）,main.ts 对缺省 policy 用本地默认（idle 30min、跳过 maxBodyMb 对比）；
- 功能可用性由「字段在不在」决定，不由版本号决定：中心想启用新行为就下发新字段，老 relay 自动得到旧语义，新 relay 自动得到新语义；
- `RELAY_BUILD`（发布 tag）只用于展示，不参与协商；不要拼进 `relayVersion`（`isVersionAtLeast` 只认 3 段数字）。

## 故障排查

| 现象 | 原因 | 修法 |
|---|---|---|
| `503 relay_not_paired` | 还没配对 / 状态文件丢了 / device token 刚被中心拒绝并清掉 | 看 `docker logs` 或 `/pair` 取码，去中心 Admin → Devices 授权 |
| plan 401 `reason:"revoked"`（设备被 admin 撤销） | admin 在 `/admin/devices` 点了 Revoke | **保留 token**：客户端收到 `503 relay_revoked`，relay 不重新配对；中心点 Unrevoke 后下一次请求自动恢复（以前一律清 token 重配，导致 unrevoke 后永远连不上） |
| plan 401（中心回 `{success:false,error:"Invalid or revoked device token"}` 且无 `reason`） | device 被删除（token_hash 无对应行）/ 中心是旧版本 | **自愈**：relay 清本地 token、写 state、自动重新配对（`recoverFromRejectedToken`），客户端收到 `503 relay_unpaired`，`/pair` 页直接出现新码；同 fingerprint 重新授权即 reauth，记录不断链 |
| plan 401 `invalid_api_key` | vk 指纹未命中（vk 被删/换 key，或 `key_fingerprint` 未回填） | 检查 vk；`GATEWAY_SECRET` 必须存在（回填与 lease 都需要） |
| plan 403 `model_not_allowed` | vk 的 `enabled_models` 不含该 model | 改 vk allowlist |
| plan 404 `model_not_found` / 400 `protocol_mismatch` | model 不在该协议的 upstream 上 | 检查 enabled_models / 协议 |
| plan 502 `upstream_unavailable` / `named_route_unavailable` | 全候选 givenUp / 命名路由目标池解析不出 hop | 看上游健康与命名路由目标 |
| plan 429 `rate_limited` | 每 device plan/report >20 rps | 降低并发（进程内限流，不占 vk 配额） |
| 413 | 本地 `GATEWAY_MAX_BODY_MB` 小于请求体 | 调大本端值（body 不经中心，中心上限不再约束） |
| `502 upstream_error` | 全链失败且无可透传的 4xx | 看 relay 日志（不回显内网地址/上游名） |
| 全部记录都是 `no_usage`（无 token） | relay 未注入 `stream_options.include_usage`，也未做估算兑底（旧版 relay 两件都没做）；或上游确实不发 usage 且估算合计为 0 | 升级 relay 到已含这两项能力的版本（report 的 `usage.estimated` 由中心转成 `status='estimated'`）；与本轮的延迟指标无关 |
| 中断请求在 Records 里完全看不到 | 旧版 relay 中断时 `usage: null`、中心整行丢弃（直连会写零 token 状态行） | 同上：升级 relay 即可（新版上报零 token + 中断 status） |
| 客户端几分钟收不到任何字节，`/pair` 页 report latency 长期 `—`，`relay_gap_count` 增长 | 上游连上了但不回响应头（中转挂死 / 连接黑洞）：请求卡在取响应头，走不到 `finish()` → 无 report、plan 10min 后过期计入 gap | 看 relay 日志的 `hop N upX ...: timeout` 定位具体 upstream；单次等待已被 `OUTBOUND_HEADERS_TIMEOUT_MS` 收敛到 120s，仍慢说明是多个 key/hop 逐个超时 |
| `relay_gap_count` 增长 | relay 崩溃/断网导致 report 丢失 | 丢失即丢失（无本地库）；该 vk 配额最多紧 10 分钟 |

## 安全边界（必须知道）

- **relay 被攻破 = 已下发的 upstream key 泄露**（60s TTL 内的 lease）。缓解手段只能是 per-device 部署（每台 relay 用不同的 upstream key 账号，泄露后单独删 key 即可）。
- report 无签名（同一 device token 认证），`failures` 会驱动全局健康标记 —— 伪造可把共享 upstream 打挂。已有 per-device 限流（20 rps），健康写入在中心侧记 `device_id` 可审计。
- 中心下发的 URL 每次请求前都过 `assertOutboundUrlAllowed(url, "upstream")`；私网 upstream 还需 relay 本地 `ALLOW_PRIVATE_UPSTREAMS`（双条件，fail-closed，原因不回显客户端）。
- 出站一律 `redirect: "manual"` + 受保护 dispatcher；不跟随 3xx（防 key 跨源泄露）。

## 已知限制

- **LLM 分类器在 relay 上退化**：分类器需要请求 body 生成摘要，而 relay 只送会话指纹与 model（不送 body）。当前 `kind='model'` 的命名路由在 relay 流量上按 priority 选链首。要真正对齐需在 plan 请求里加分类器摘要字段（**待定**）。
- **devices 列表不显示 token 前缀**：中心只存 `sha256(token)`，哈希不可反推且表里无前缀列，所以按 `name` + `fingerprint` 前 8 位 + `last_seen_at` 识别（**确定不做前缀列**）。

## 相关代码

| 文件 | 职责 |
|---|---|
| `src/lib/gateway/plan.ts` | `buildPlan()`：唯一决策点（中心） |
| `src/lib/gateway/lease.ts` | lease seal/open + `generateDeviceKeypair` |
| `src/lib/gateway/plan.contract.test.ts` | 与 `proxy.ts` 的链组装契约（oracle 测试） |
| `src/lib/device/*` | 配对 / token / device store / report 健康规则 / plan deps / vk 指纹解析 |
| `src/lib/auth/device-guard.ts` | `withDeviceAuth`（device token，与 `withAuth` 平行不复用） |
| `src/routes/api/device/**` | pair/start、pair/poll、pair/lookup（会话态：授权前身份核对）、plan、report |
| `src/routes/api/admin/devices/**` | 列表 / 配对授权 / 改名 / 撤销 / 删除 / 统计 |
| `src/relay/**` | relay 执行器与内联配对页（不得 import DB / 认证 / proxy） |
| `src/relay/latency.ts` | relay 侧 RTT 分钟桶（5h × 1min，纯内存） |
| `src/lib/device/latency.ts` | 中心侧 RTT 桶：解析自校验 / 覆盖写 / 5h 修剪 / 列表聚合 |
| `src/components/admin/DevicesPanel.tsx` | `/admin/devices` 页面 |
| `src/dev/fake-upstream/**` | 三协议模拟上游（openai / anthropic / gemini / responses）：多 key 多 model + 失败注入 + 请求日志；`npm run fake-upstream` 起进程，或 `createFakeUpstream()` 进程内用 |
