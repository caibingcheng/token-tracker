# 安全与部署注意事项

> 面向使用者的部署安全提示。实现层面的防护细节见 [`agents/deployment.md`](./agents/deployment.md) 与 [`agents/api-routes.md`](./agents/api-routes.md)。

## 首次设置向导（一次性 bootstrap token）

`ADMIN_API_KEY` 未设置且 DB 无 key 时，进程启动会把随机的一次性 setup token（`st-<32 hex>`）打印到启动日志（`docker logs`），Web 向导必须粘贴它才能创建 admin key；没有 token 的请求一律 403。token 只在进程内存在，重启换新，setup 成功后入口永久关闭。

仍建议**生产环境直接设置 `ADMIN_API_KEY`**，让向导完全不出现。token 等同于首次初始化权限：不要贴进工单或聊天记录，也注意容器日志收集器（docker logs / journald / 日志平台）会持久化它。多实例部署时各实例 token 独立（进程内生成），设置请求需落到打印该 token 的那个实例。

## 公网部署请走 HTTPS

虚拟 key 走明文 header，会话 token 走明文 header 或 `tt_session` cookie（纯 http + LAN IP 部署下不设 `Secure`）。反代（Caddy / Nginx）终止 TLS 后转发到容器 3000 端口（compose 示例绑定宿主 `127.0.0.1:3001`，裸 `docker run` 按 `-p` 绑定），并设置 `proxy_set_header X-Real-IP $remote_addr` + `X-Forwarded-For $proxy_add_x_forwarded_for`，然后设 `TRUSTED_PROXY=true` 才有精确 IP 限流（默认 false 用 socket 对端地址做桶，同机反代下所有客户端共用一个桶）。

公开用量快照 `GET /api/cli` **默认关闭**（403）；需要免认证状态小组件的部署显式设 `PUBLIC_CLI_ENABLED=1`。

upstream、proxy 与多实例同步均兼容 HTTP/HTTPS，便于本机和内网部署；私网地址仍受 SSRF 策略保护，内网目标使用 `ALLOW_PRIVATE_UPSTREAMS=true`，sync 的 loopback 可直接使用。

## 密钥卫生

`.env*`（除 `.env.example`）、`*.pem`、`*.p12`、`*.pfx`、`id_rsa*`、`credentials*`、`secrets*`、`**/.gateway-secret` 已加入 `.gitignore`；本机 `.env` 建议 `chmod 600`。

## `GATEWAY_SECRET` 丢失不可逆

dev 自动生成的密钥在 `<db 目录>/.gateway-secret`。数据库里已加密的 upstream key / 虚拟 key / 同步 token 只能用它解密；**已有数据库时该文件丢失，`npm run dev` 会直接拒绝启动**（不会静默重建）。备份数据库时请一并备份这个文件。

## 忘记登录 key

删除 SQLite `settings` 表中的 `admin_api_key` 行，即回退到 `ADMIN_API_KEY` 环境变量。

```bash
sqlite3 ./data/token-tracker.db "DELETE FROM settings WHERE key = 'admin_api_key';"
```
