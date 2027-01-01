## 项目概述
把厂长资源 `changzhang.tv`（主源，替代原 4K 站 `4kcz.com`）与 `bfzy1–5.tv`（暴风，元数据兜底 + 可播直链 `v.fengbao14.com`，2026-11 曾全站 404，2026-12 复测恢复）的公开采集接口适配为一个统一的 TVBox / MacCMS 兼容 JSON 片库。服务只读取源站公开接口，不保存影片文件；播放时返回上游直链 m3u8 地址。

## 技术栈
- Node.js 24+；线上运行于 Cloudflare Workers（`nodejs_compat`），内置 `http`/`https`/`fs`/`path` + `node:sqlite`
- 存储：PostgreSQL（`pg`，Cloudflare Hyperdrive 连接 Neon）优先；未配置连接串时回退本地 SQLite（`node:sqlite`，进程重启即丢失）
- 两个源均为 MacCMS JSON API，无需 HTML 解析；ID 前缀区分命名空间：厂长 `cz-N`、暴风纯数字
- 进程内 Map 缓存 + 数据库缓存：列表 60min、详情 12h、TVBox 配置 1h；过期目录先返回再后台刷新
- 直播快照缓存 24h 并落库（`live_snapshots` 单行表）：冷启动/跨实例直接读库，采集成功后写回

## 目录结构
- `dyrs-vod-web/server.mjs`：全部路由与业务逻辑；默认导出 `requestHandler`，同时供本地 `http.createServer` 与 Cloudflare Worker 调用
- `dyrs-vod-web/db-layer.mjs`：存储工厂 `initStores()`，优先级 postgres → sqlite；`DISABLE_DB=1` 可完全禁用
- `dyrs-vod-web/pg-store.mjs`：PostgreSQL 存储（自动建表，异步接口）
- `dyrs-vod-web/catalog-store.mjs`：本地 SQLite 影片、剧集元数据与查询快照；播放地址不入库
- `dyrs-vod-web/admin-store.mjs`：本地 SQLite 站点设置、广告位、激活码、账号与管理员会话
- `dyrs-vod-web/sqlite-compat.mjs`：`node:sqlite` 驱动封装（pragma/exec/prepare/transaction）
- `dyrs-vod-web/public/`：前端静态页（`index.html`、`app.js`、`styles.css`、`admin.html`、`admin.js`、`admin.css`、`favicon.svg`、自托管的播放器 `hls.min.js`）
- `dyrs-vod-web/wrangler.jsonc`：Cloudflare Worker 入口与绑定（Static Assets、Hyperdrive、KV、Cron）
- `dyrs-vod-web/build.sh`：构建到 `dist/`（复制全部非 `*.test.mjs` 运行时模块 + `public/` + `assets/` + `tools/`，再装生产依赖）；`dyrs-vod-web/run.sh` 生产启动（支持 `-p`，默认 `PORT=8000`）；`dyrs-vod-web/run-preview.sh` 平台预览启动（`env -i` 清空环境变量强制 SQLite，端口 5000）
- `dyrs-vod-web/card-renew.mjs`：卡密/续期天数工具（`pg-store`、`server` 依赖）；`dyrs-vod-web/live-verify.mjs`：直播线路手工核验脚本；`dyrs-vod-web/worker.mjs`：Cloudflare Worker 独立入口
- 根 `.coze` / `dyrs-vod-web/.coze`：Coze 平台入口（`project_type = "web"`，`preview_enable = "enabled"`，预览走 `[dev].run = bash dyrs-vod-web/run-preview.sh`；`[subprojects].path = ["dyrs-vod-web"]` 层入子项目，部署经 `build.sh` → `dist/run.sh -p 5000`，保留原 `sub_id = e6f311f5`）；正式生产部署仍走 Cloudflare Workers
- `dyrs-vod-web/tools/import-neon-csv.mjs`：Neon 导出 CSV 全量备份导入本地 SQLite（按列名特征识别表，映射 auth_tokens→account_tokens、site_ads→ads、device_keys→card_devices、site_settings→settings；email_key/数值外键空串转 NULL；幂等可重跑）
- `dyrs-vod-web/tools/sync-platform-pg.mjs`（`npm run db:sync`）：同样的 CSV 同步到平台 PostgreSQL，按主键 upsert
- `dyrs-vod-web/tools/backup-to-oss.mjs`（`npm run db:backup`）/ `restore-from-oss.mjs`（`npm run db:restore`）：业务表 JSON 快照与对象存储之间的备份、恢复
- `dyrs-vod-web/.env.example`：环境变量全量清单（入库）；`.env.local` 实际配置（gitignore），`run.sh` 启动时自动加载

## 关键入口
- `/api/vod/list`、`/api/vod/search`、`/api/vod/detail`（别名 `/api.php/provide/vod`、`/vod`、`/`）：`ac=list|detail`、`t` 一级分类 1–5 或二级 MacCMS type_id（21/24/31/46…）、`year`、`wd`、`ids`；默认每页 40 条
- `/play.m3u8`、`/resolve`：同源播放链接（`?id=<id>&p=<sequence>`）与播放地址解析
- `/api/vod/tvbox`：TVBox 配置，线上正确端点（不是 `/tvbox.json`）
- `/api/site`、`/api/ads?slot=carousel|nav`：前台站点配置与广告位
- `/watch.m3u8`：网页点播代理清单（播放器只接触本站域名）；`/api/history`：观看记录（登录态）
- `/api/auth/qr/new`、`/api/auth/qr/poll`：扫码登录会话创建与状态轮询（读写绕过 Hyperdrive 查询缓存）
- `/api/auth/register|login|logout|renew`、`/api/auth/me`：账号注册/登录/登出/续期；注册需邮箱验证（Resend 发信），`POST /api/auth/verify-email`（6 位验证码）或 `GET /api/auth/verify-email?token=`（一键链接）完成验证，`POST /api/auth/resend-verification` 重发；网页用 HttpOnly Cookie `qy_auth`，TVBox 用 `?token=`、`X-Auth-Token` 或 `Authorization: Bearer`；鉴权顺序 `?token=` → `X-Auth-Token` → Bearer → `qy_auth` Cookie。`/api/auth/me` 返回三态错误码：`login_required`（未登录）/ `account_unauthorized`（账号未授权）/ `authorized`
- `/api/auth/oauth/providers`：返回 Google / GitHub 是否已配置；`/api/auth/oauth/<provider>/start|callback`：第三方一键登录授权与回调（state 校验，仅登录已有账号）
- `GET /api/auth/oauth/bindings` 与 `POST /api/auth/oauth/unbind` 管理本人已绑定的 Google / GitHub 身份
- `/api/card/verify?code=`：激活码有效性查询（只查不核销）；卡密仅用于注册/续期激活
- `/api/health`：健康检查

## 后台
- `/admin` 静态后台；接口前缀 `/api/admin/*`，Cookie 会话（`qy_admin`，HttpOnly，7 天）
- 数据库为空时用 `ADMIN_PASSWORD`（缺省 `admin123`）初始化密码；登录后应立即在「站点与账号」修改
- 广告位：`carousel` 最多 5 条（首页轮播），`nav` 为顶部导航广告条；仅启用且站点广告开关打开时前台展示
- 激活码：批量生成、状态筛选、停用/恢复、删除、导出 CSV；状态 `unused|used|disabled`。注册时核销 `unused`（或已用但未绑定账号的存量卡）并写入 `card_keys.account_id`；`days=0` 为永久；账号到期/停用后 token 访问返回 401。旧 `?code=` 直连在 `LEGACY_CARD_AUTH=1`（默认）时仍可临时访问，已被账号认领的卡密失效
- 账号：后台可创建、停用/恢复、续期、重置密码、删除、导出 CSV；有效期按 `permanent` / `expires_at` 计算，token 仅存 SHA-256
- 站点设置：站点名、副标题、公告、页脚、轮播间隔、广告总开关；保存后前台即时生效
- 后台修改类接口校验同源 Origin；未登录返回 401，前端自动回到登录页

## 统一故障链
- 目录、搜索、详情、播放解析统一顺序：`changzhang.tv → bfzy1–5.tv`
- 每个源总 Deadline 5 秒（`UPSTREAM_TIMEOUT_MS`，默认 5000），超时或异常立即切下一个源
- ID 约定：厂长 `cz-N`、暴风纯数字；不同源的 ID 不得互传（数字段各自独立，互传会放错片）
- 分类：厂长 `type_id` 1–5 与我方一级分类一一对应，列表行经 `CZ_LEAF_TO_HEADLINE` 归一；子分类与年份筛选回退暴风
- 双源播放：详情与 `/play.m3u8` 的分组来自同一个 `playGroupsFor()`——「趣影一线」= 条目自身来源，「趣影二线」= 另一采集源对位的同片线路；两源按片名（忽略大小写与空格）+ 年份对位，对位不到就只有一线。剧集序号 `p` 是跨线路的全局连续序号，详情展示与播放解析必须用同一份分组，否则序号错位
- 全部失败：浏览器文档导航回 `/?error=playback` 并提示“所有播放源暂不可用”；API、TVBox、`/resolve` 返回 HTTP 502 JSON
- 502 的对外文案固定为 `片源暂时不可用，请稍后重试`（`SOURCE_DOWN_MESSAGE`），上游内部错误（如 `cz:all cz providers unavailable`）只进服务端日志，不透传给用户；前端 `friendlyDetailError()` 再兜一层，GET 请求遇 5xx 自动重试一次
- 海报代理：图床冷缓存时首字节常见 3~10 秒，海报回源单独用 `IMAGE_TIMEOUT_MS`（默认 20000），不复用 5 秒的接口 deadline；回源超时/网络错误时 302 让浏览器直接取图床（图床带 24h 缓存且允许跨域），只有图床明确返回 4xx 才回 404
- 点播媒体跨源 302：媒体 CDN 会把分片跳到另一个 CDN 域名（厂长 `xgplay*.dibgrt.com` → `*.zhuihuidian.icu`），运行时默认只跟随同源跳转，不放行就整条线 502。`fetchVodPlaylist` 与 `/vod-seg`、`/vod-key` 必须传 `redirectAllowed: (next) => vodUrlAllowed(next.toString())`，与直播路径的 `liveUrlAllowed` 一致——跳转目标仍要过公网校验，避免借重定向打内网

## 直播播放策略
- 频道去重：`mergeLiveChannels` 先按 `nameKey` 合并同台（画质/`频道` 后缀、省份前缀、`XX新闻综合` 写法、央视中文别名、卫视中英文别名），再按线路集合 Jaccard ≥ 0.5 且簇内完全连接的约束合并「同流不同名」的台，多线路统一放进 `channel.lines`（前端显示「N 条线路」）；日期/时间样式的占位台名按垃圾条目丢弃
- 账号门槛：`/live-proxy.m3u8`、`/live-seg`（网页端直播代理入口）在 `AUTH_PROTECTED_PATHS` 中，与片库同一套 token 校验；网页用 HttpOnly Cookie `qy_auth` 自动带上。TVBox 走 `/live.m3u`（上游直链），不受影响。前端 `startLivePlayback()` 另有登录闸门：未登录直接提示「登录后才可观看直播」并弹登录框，不做线路探测；探活遇到 401 记为 unknown（未授权不是线路故障）
- `/api/live/warm` 保持公开：Cloudflare Cron 用 `internalGet` 无凭据调用，保护它会导致定时预热失效
- 起播策略：候选线路全部探完才起播（6 路并发、最长 6.5s），不做乐观起播；探测三态 `alive` / `dead` / `unknown`（代理 5xx/408/429/超时算 unknown，不算死）
- 选线优先级：`alive` → `unknown` → 顺序首条；已判死的线路不再重试
- 直连优先：HTTPS 页面且源站带 CORS（浏览器 `mode:'cors'` 探测通过）时浏览器直连上游，不占本站带宽；否则走同源代理（HTTP 线路在 HTTPS 页面会被混合内容拦截，只能代理）。直连失败自动回落代理重试一次
- 换台：某频道线路全部用尽时自动切到列表里的下一个频道并循环（`autoSwitchTried` 记录已试频道，一轮试完清空重来）；用户手动选台会清空该记录，自动换台不会覆盖用户选择
- 探测结论按频道隔离：`selectLiveChannel()` 先清空 `liveState.probeResults` 再渲染线路按钮，新频道的线路在结果出来前显示「检测中」；否则会沿用上一个频道的「可用/失效」标签，失败回写也会拿旧结论把新频道误判成全部线路不可用而误换台
- 列表刷新不换台：`loadLiveChannels()` 重绘列表后只刷新高亮，不重新 `selectLiveChannel()`（会重置探测状态并重新起播）；当前频道不在本页（分组/分页/搜索词变了）时保持正在播的节目，不擅自切到列表第一个
- 探活省流量：服务端 `healthAlive` 结论直接采纳，不再为整页频道重复回源探测；用户点开某台仍会重新探活
- 后台 B 层选源：`/api/admin/live/status` 返回 `pick.github`（有 `GITHUB_TOKEN`）与 `pick.local`（非 Worker/Vercel）两个能力位，后台据此禁用不可用的触发按钮并说明原因，不让用户点了才吃「未配置环境变量」；生产 Worker 上两条路都不可用时靠 `.github/workflows/live-pick.yml` 的定时任务
- 前端资源版本：`public/index.html` 里 `/app.js?v=...` 的版本串必须随 `public/app.js` 改动一起更新（静态资源 `max-age=86400`，不改版本号用户会一直跑旧代码）

## 环境变量
- `DATABASE_URL` / `POSTGRES_URL` / `POSTGRES_URL_NON_POOLING`（或 `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`）：PostgreSQL 连接；线上 Worker 通过 `HYPERDRIVE` 绑定访问 Neon
- `VOD_DB_PATH`：本地 SQLite 回退时的文件路径，默认 `dyrs-vod-web/data/catalog.db`
- `DISABLE_DB`：设为 `1` 时禁用数据库，全部请求实时回源，后台不可用
- `CZ_UPSTREAM_HOST`：厂长 API 镜像列表，默认 `https://api.changzhang.tv`（兼容旧变量 `FOURKCZ_UPSTREAM_HOST`）；`CZ_SITE_HOST` 为主站 Referer，默认 `https://changzhang.tv`
- `VOD_UPSTREAM_HOST`：暴风线路列表，默认 `bfzy1–5.tv`
- `UPSTREAM_TIMEOUT_MS`：单源总超时，默认 5000
- `IMAGE_TIMEOUT_MS`：海报回源超时，默认 20000（图床冷缓存首字节慢，不能用接口的 5 秒 deadline）
- `UPSTREAM_MIN_INTERVAL_MS`：同一主机两次请求的最小间隔，默认 400（防风控）
- `UPSTREAM_COOLDOWN_MS`：主机失败后的冷却时间，默认 120000（2 分钟）
- `UPSTREAM_BLOCK_COOLDOWN_MS`：主机被拦截/停运后的冷却时间，默认 900000（15 分钟）
- `UPSTREAM_LIST_TTL_MS` / `UPSTREAM_DETAIL_TTL_MS`：列表/详情缓存与入库有效期，默认 3600000 / 43200000（60min / 12h）
- `VOD_PAGE_SIZE`：前台/TVBox 列表每页条数，默认 40（10–100）
- `ADMIN_PASSWORD`：数据库为空时的初始管理员密码，默认 `admin123`
- `REQUIRE_CARD`：默认开启（`!== '0'`）。开启后片库列表/详情/搜索/TVBox 配置/播放解析/直播均需有效账号 token；关闭则公开访问。网页端直播代理入口（`/live-proxy.m3u8`、`/live-seg`）同样受保护
- `LEGACY_CARD_AUTH`：默认 `1`，允许旧 `?code=` 卡密过渡访问；存量客户端全部换成 `?token=` 后可设 `0`
- `AUTH_TOKEN_TTL_DAYS`：账号 token 有效期天数，默认 180
- `EMAIL_VERIFY`：默认开启；设 `0` 关闭注册邮箱验证（仅本地调试/应急）
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`：Google OAuth 客户端（Worker secret）；两者都配置后登录弹窗显示「Google 一键登录」，回调地址为 `<站点>/api/auth/oauth/google/callback`
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`：GitHub OAuth App（Worker secret）；回调地址为 `<站点>/api/auth/oauth/github/callback`
- `OAUTH_BASE_URL`：OAuth 回调站点覆盖，默认取 `PUBLIC_URL` 或请求 Host；反向代理域名不一致时使用
- 第三方登录优先匹配已绑定身份或同邮箱账号；未绑定的第三方身份首次登录会自动建号（体验 7 天）并绑定，之后同一身份直接登录同一账号。账号面板支持查看绑定与解绑
- `DNSHE_TOKEN`：DNSHE 邮箱（mail.v.cd）OpenAPI Token（Worker secret），与 `DNSHE_MAILBOX_ID` 同时配置后作为首选发信通道
- `DNSHE_MAILBOX_ID`：DNSHE 发信邮箱的 mailboxId，如 `mbx_...`；免费域名无法在 Resend 验证时用它发信
- `RESEND_API_KEY`：Resend 邮件服务 API Key（Worker secret），DNSHE 未配置时兜底；两者都缺时线上注册返回 503
- `RESEND_FROM`：Resend 发件人，如 `趣影 <no-reply@mail.example.com>`，域名需在 Resend 验证
- `EMAIL_VERIFY_TTL_MIN`：验证码/链接有效期分钟数，默认 30
- `EMAIL_VERIFY_DEV_ECHO`：本地无 Resend Key 时回显验证码到响应，默认关闭（Workers 不生效）
- `PUBLIC_URL`：对外域名，用于生成 TVBox api 与播放链接；未设置时按请求 Host 推断
- `LIVE_CACHE_TTL_MS`：直播快照内存+数据库有效期，默认 86400000（24h）；`LIVE_COLD_WAIT_MS`：冷启动首个请求同步等待采集的上限
- `LIVE_PL_CACHE_TTL_MS`：直播媒体清单（`/live-proxy.m3u8`）内存缓存时长，默认 4000（直播为滑动窗口，只做短缓存削峰，不做长缓存）
- `LIVE_PL_STALE_TTL_MS`：清单缓存过期后仍可回退服务的时长，默认 60000；上游失败时用最近一份成功清单续播，避免一次抖动整条线路显示不可播
- `LIVE_SEG_CACHE_TTL_MS`：直播分片（`/live-seg`）内存缓存时长，默认 60000；切台/重试/重连重复请求命中
- `LIVE_SEG_CACHE_MAX_ITEM` / `LIVE_SEG_CACHE_MAX_BYTES`：分片缓存单片与总字节上限，默认 8MB / 64MB，超出按写入序淘汰（1080p 分片常见 2-4MB，单片上限需覆盖）
- `SCHEDULED_COLLECT`：Node 长驻实例的定时采集开关，默认 `1`；`0` 关闭（预览脚本已设 0）。`SCHEDULED_COLLECT_INTERVAL_MS` 默认 600000（10 分钟）、`SCHEDULED_COLLECT_PAGES` 默认 2（上限 6），与 Workers 的 `*/10 * * * *` cron 对齐
- `COLLECT_TOKEN`：驱动 `/api/admin/collect` 的采集密钥（与后台「采集密钥」等价），供外部定时任务在无管理员凭据时使用
- `PORT`：本地监听端口，默认 8000（Worker 不使用）
- `PAY_KEY`：支付系统签名密钥（必填），需与支付系统后台 `key` 一致；缺失时下单与回调签名均会失败。
- `PAY_BASE`：支付系统 Base URL，默认 `https://mpay.loyin.de5.net`。
- `PAY_NOTIFY_URL`：异步回调地址，默认 `${对外域名}/pay/notify`；支付系统会 GET 该地址，须公网可达，且回调须原样返回文本 `success`。
- `PAY_RETURN_URL`：支付完成跳转地址，默认 `${对外域名}/pay/return`。
- `PAY_PRICE_DAYS`：价格到卡密天数映射，如 `10:30,50:180,100:365`；未命中价格一律拒绝下单（`days=0` 表示永久）。

## 上游采集节流
- 每个主机独立排队，同一主机请求间隔不小于 `UPSTREAM_MIN_INTERVAL_MS`，避免并发突发
- 列表缓存 60 分钟、详情缓存 12 小时；相同 URL 的并发请求合并为一次上游抓取
- 每次真实采集（列表/搜索/详情）都立即写入数据库；Worker 上过期缓存改为同步刷新，避免实例回收导致刷新结果丢失
- 厂长列表的多页拉取与 `ac=detail` 详情补全按页串行（共用主机节流），避免并发突发
- 三个源均为 JSON 接口，无 WAF/TLS 指纹问题；厂长请求带 `Referer: https://changzhang.tv/` 与浏览器 UA
- 返回停运/拦截/验证码页或请求失败的主机进入冷却期，期间直接跳过，由下一个镜像接管

## 运行与部署
- 本地启动：`cd dyrs-vod-web && npm install && npm start`（需 Node 24+）
- 平台预览：`bash dyrs-vod-web/run-preview.sh`（`env -i` 隔离环境变量强制 SQLite，端口 5000，`REQUIRE_CARD=0`）
- 构建：`bash dyrs-vod-web/build.sh` 输出到 `dist/`（自动复制全部非测试 `.mjs`，新增模块无需改脚本），并在产物目录安装生产依赖
- 线上：Cloudflare Worker `quying-vod`（Workers Builds 连接 GitHub 仓库 `ly194589/quying-vod`，推送 `main` 自动构建部署），生产域名 `https://quying.de5.net`，另有 `https://quying-vod.aiduanju-ly194589.workers.dev`
- 部署命令 `npx wrangler deploy`；`wrangler.jsonc` 配置 Hyperdrive 连接 Neon + Static Assets + KV + Cron
- 数据库：Neon Postgres（`quying-db`），Worker 通过 Hyperdrive 绑定 `HYPERDRIVE` 访问
- Worker 入口为 `server.mjs` 的默认导出 `requestHandler`，静态资源由 `wrangler.jsonc` 的 `assets.directory`（`public/`）提供

### 数据库连接方式（四种场景）
1. **本地连线上 Neon（开发/调试推荐）**  
   Neon 控制台 → 项目 `quying-db` → Connection Details 复制连接串（Pooler，`ep-xxx-pooler.<region>.aws.neon.tech`）：
   ```bash
   cd dyrs-vod-web
   $env:DATABASE_URL = "postgres://<user>:<pass>@ep-xxx-pooler.<region>.aws.neon.tech/quying-db?sslmode=require"
   npm start
   ```
   启动日志出现 `[quying] using external PostgreSQL for persistence` 即连上。临时用只设当前窗口变量；长期用写进 `.env.local`（已在 `.gitignore`，不泄露）。

2. **数据库客户端（DBeaver / Navicat / psql）**  
   - Host：`ep-xxx-pooler.<region>.aws.neon.tech`（连接池，推荐）  
   - Port：`5432`，Database：`quying-db`，SSL：`require`，User/Password 同上  
   - 直连（不用 pooler）时 Host 去掉 `-pooler` 后缀

3. **Neon 控制台 SQL Editor（最快、零配置）**  
   Neon 控制台 → `quying-db` → Databases → Tables，网页直接跑 SQL；查 `pay_orders`、`card_keys`、`accounts` 明细最方便。

4. **线上 Worker 侧（已配 Hyperdrive）**  
   绑定 `HYPERDRIVE`，连接串装在 Hyperdrive 配置里，Worker 自动读取，**无需手动维护**；只有兜底 secret `DATABASE_URL` 时才需要 `wrangler secret put DATABASE_URL` 更新。

### 扣子平台数据库导入
- 通过 `exec_sql` 工具（PostgreSQL，develop 环境）导入 Neon 导出 CSV 数据
- 时间戳列必须用 `BIGINT`（毫秒级时间戳如 `1796459467635` 超过 `INTEGER` 上限 2,147,483,647，用 `INTEGER` 会导致 INSERT 静默失败）
- 表名映射：`auth_tokens`→`account_tokens`、`site_ads`→`ads`、`device_keys`→`card_devices`、`site_settings`→`settings`
- 8 张业务表（accounts/account_tokens/card_keys/card_devices/ads/settings/admin_sessions/pay_orders）已成功导入
- `live_snapshots`（3.2MB JSON，11516 频道）因单条 SQL 大小限制无法通过 `exec_sql` 导入，需通过 Neon 控制台 SQL Editor 或 Node pg 脚本导入

## 平台灾备环境（Cloudflare Workers 故障时接管）
平台沙盒自带 PostgreSQL 与 S3 对象存储，作为 CF 瘫痪时的备用运行底座；数据写入由脚本同步，不依赖 Worker。

### 数据库
- 平台 PostgreSQL 由 `pg-store.mjs` 自动建表，共 15 张：accounts、account_tokens、account_oauth、card_keys、card_devices、admin_sessions、ads、settings、pay_orders、live_snapshots、live_custom_sources、manual_vods、vods、queries、health_check
- 平台部署时自动注入 `PGDATABASE_URL` / `PGHOST` 等，`db-layer.mjs` 直接识别为 postgres，无需额外配置
- 管理员统一凭据：账号 `admin` / 密码 `GSA3829YnfxEJ.w`，两侧都已落库并校验通过——平台 PG 的 `settings.admin_password_hash`（后台登录）与 `accounts.admin.password_hash`（前台账号登录，permanent 不过期），本地 SQLite（预览）同样一致。线上 Neon 由用户侧维护
- 数据同步：`npm run db:sync -- /tmp/neon-csv`（读 Neon 导出 CSV，按主键 upsert，幂等）。`accounts` 按 `username_key` 冲突处理，避免与平台已有 id 撞车；`card_devices` 主键是复合键 `(code, device_id)`
- `vods` / `queries` 是缓存表，不导入（`vods` 只存下游采集结果）；由下面的采集工具主动灌入，不依赖 Web 请求触发

### 片源与节目落地（平台侧全量采集）
- 上游抓到的片源写 `vods`（列表元数据 + `detail_ready` 标记是否已含剧集/播放线路）、查询快照写 `queries`；直播节目写 `live_snapshots`（单行 JSON，含全部频道）
- 采集逻辑统一由 `server.mjs` 的 `collectBatch`（列表，游标存 `settings.collect_cursor`）与 `fetchDetail`（详情）完成，工具只做驱动，不复刻上游适配
- **定时采集与 Cloudflare Cron 同节奏**：Node 长驻实例（平台部署）在启动后自动注册定时器，每 10 分钟调 `collectBatch({pages: 2})` 推进两页目录采集、每小时预热直播快照；Workers 走 `wrangler.jsonc` 的 `*/10 * * * *` 与 `0 * * * *`，两条路径互斥不会重复
  - 开关 `SCHEDULED_COLLECT`（默认 `1`）——设 `0` 关闭；`run-preview.sh` 已显式传 `0`，预览环境不打上游
  - 节奏可调：`SCHEDULED_COLLECT_INTERVAL_MS`（默认 600000）、`SCHEDULED_COLLECT_PAGES`（默认 2，上限 6）
  - 首轮固定在启动后 60 秒执行，避开直播预热与首批用户请求；同一时刻只跑一轮（`collecting` 互斥）
  - 实测日志：`[cron] scheduled tasks on: collect 1 page(s) every 2min, live snapshot hourly` → `[cron] collect +1 page(s), cursor 0/664`
- 需要一次性灌满时再用命令行工具（用完即停，不要常驻）：
  - `npm run collect:platform -- --base=http://127.0.0.1:5002 --password=xxx [--pages=6] [--max-batches=N] [--reset] [--detail=N]`：循环调后台 `/api/admin/collect` 逐页灌列表；`--reset` 把游标重置到起点（直连数据库改 settings）；`--detail=N` 结束后用临时账号（跑完即删）对 `detail_ready=0` 的条目补详情
  - `npm run collect:detail -- --base=... --password=xxx --detail=400`：只补详情（`--detail-only`），约 1.1 条/秒
  - 补详情必须用 `ids=` 参数（MacCMS 兼容接口，`id=` 会返回 `ids is required`）
- 速度参考（单主机节流 400ms 限制下）：列表约 240 条/批（6 页 ≈ 9.6s），全量 8 个分类约 10300 页、4~5 小时；详情约 1.1 条/秒。列表采集与详情补全共用同一节流器，串行执行，不要同时开多个
- 直播快照在服务冷启动首个请求时自动采集并落库（实测 3206 频道 / 数 MB），无需手工触发；`/api/live/warm` 可主动预热
- 采集密钥通道：`POST /api/admin/collect` 除后台会话外也接受 `settings.collect_token`（后台「采集密钥」生成）或 Worker secret `COLLECT_TOKEN`，供外部定时任务在无管理员凭据时驱动采集
- 详情补全的失败几乎都来自上游源不可用（如厂长源返回 `cz:all cz providers unavailable` 502），不是脚本问题；该源恢复后重跑 `npm run collect:detail` 即可补齐，`detail_ready=0` 的条目会一直留在候选集里

### 对象存储（数据库备份）
- 平台注入 `COZE_BUCKET_ENDPOINT_URL` / `COZE_BUCKET_NAME`，SDK `coze-coding-dev-sdk` 的 `S3Storage` 直接可用（`devDependencies`，不进 `dist` 产物）
- `npm run db:backup`：导出 10 张业务表为 JSON 快照上传到 `db-backups/quying-<时间戳>_<uuid>.json`（约 14KB）
- `npm run db:restore`：默认取 `db-backups/` 下字典序最大快照，按主键 upsert 恢复；也可 `--key=...` 指定
- 备份/恢复均已实测：上传 → `listFiles` → `readFile` 读回解析 → 恢复到平台 PG 全部通过

### 主站数据同步（`npm run db:sync-main`）
- `tools/sync-from-main.mjs`：用后台管理员密码登录主站（默认 `https://quying.de5.net`），拉取 `settings` / `ads` / `accounts` / `cards` / `live/sources`，按主键 upsert 到平台 PG，并把整包快照上传到 `main-site-sync/<时间戳>.json`
- 用法：`npm run db:sync-main -- --base=https://quying.de5.net --password=xxx`（`--no-backup` 跳过对象存储）
- 边界：后台接口不返回 `password_hash`，账号只同步非密码字段——已存在账号保持平台侧原密码，新建账号密码为空需手动设；`pay_orders` / `account_tokens` 没有后台导出接口，只能用 CSV 快照导入
- 主站启用了 Google / GitHub 一键登录（`/api/auth/oauth/providers` 两者均为 `true`），平台侧需补齐 4 个 OAuth secret 才能对齐
- 片库缓存（`vods` / `queries`）不从主站搬，由平台侧定时采集逐步追平；直播快照同样由平台侧自行采集（结构含 `sourcesTag`，人工拼接会失效）

### 环境变量

#### Coze 平台侧部署实例需补齐的环境变量（与主站 Worker secret 对齐）
| 变量 | 说明 | 来源 |
|------|------|------|
| `PAY_KEY` | 支付签名密钥 | 主站 Worker secret / 支付系统后台 |
| `RESEND_API_KEY` / `RESEND_FROM` | 邮件发送 | 主站 Worker secret / Resend 控制台 |
| `DNSHE_TOKEN` / `DNSHE_MAILBOX_ID` | DNSHE 邮件（二选一） | 主站 Worker secret / DNSHE 控制台 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google 一键登录 | 主站 Worker secret / Google Cloud Console |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub 一键登录 | 主站 Worker secret / GitHub Developer Settings |
| `EMAIL_VERIFY` | 邮箱验证开关 | 平台侧强制 `0`（无发信通道） |
| `PUBLIC_URL` | 对外域名 | Coze 部署域名 |
| `SCHEDULED_COLLECT*` | 定时采集节奏 | 已在 `.env.local` 配置 |
| `COLLECT_TOKEN` | 采集密钥 | 已自动生成并同步入库 |

> ⚠️ 这些变量需在 Coze 平台「环境变量」面板填入真实值后重新部署。预览环境（`run-preview.sh`）不受影响，仍走 SQLite 且 `EMAIL_VERIFY=0`。

- `dyrs-vod-web/.env.example` 是全量清单（入库）；`.env.local` 是实际配置（gitignore，不入库）
- `run.sh` 启动时自动加载 `$SCRIPT_DIR/.env.local` 或上一级 `.env.local`（已存在的环境变量优先，不被文件覆盖）；`dist/run.sh` 因此能读到项目根的 `.env.local`
- `run-preview.sh` 不加载 `.env.local`，用 `env -i` 显式传参，保持强制 SQLite
- 平台缺失的 secret 分两类处理：
  - **能自有的 → `npm run env:platform`**（`tools/gen-platform-env.mjs`）生成 Coze 侧独立值，不覆盖已有非空项：
    - `PAY_KEY`：32 字节随机 hex。签名链路可用，但与支付服务商 key 不一致，平台侧下单需重新与商户对账后才真正能付
    - `COLLECT_TOKEN`：24 字节随机 hex，并同步写入平台库 `settings.collect_token`，让主站密钥在平台侧失效
    - `EMAIL_VERIFY=0`（强制覆盖）：平台侧没有发信通道，开启会让注册卡在发信失败；关闭后注册直接激活（`emailVerified:true`、`pending:false`）
    - `PUBLIC_URL`：传 `--public-url=https://<平台域名>` 写入，TVBox 配置的 api 地址即指向平台实例
  - **必须真实凭据、无法生成 → 保持留空**：`RESEND_API_KEY`/`RESEND_FROM`、`DNSHE_TOKEN`/`DNSHE_MAILBOX_ID`、Google/GitHub 四个 OAuth secret（留空时 `/api/auth/oauth/providers` 返回 false，前端不显示第三方登录入口）
- `run-preview.sh` 额外传 `EMAIL_VERIFY=0`，预览注册同样不依赖发信

### 灾备切换验证（2026-12-12）
- `bash dyrs-vod-web/dist/run.sh -p 5002` → `[quying] using external PostgreSQL`，健康检查 `store:"postgres"`、`hasDbEnv:true`
- 管理员登录、后台概览、站点配置、账号创建/登录/续期/删除、带 token 片库列表（103866 条）、TVBox 配置全部正常
- `REQUIRE_CARD=1` 时无 token 请求返回 401 `login_required`，与线上一致

## 用户偏好与长期约束
- 源站停运、访问拦截、非 JSON、关键结构缺失一律视为故障并切换，绝不把错误响应伪造成成功数据
- 播放地址取自采集接口返回的直链 m3u8，不解析或执行上游页面 JavaScript
- 播放/媒体 URL 来自可信采集接口：厂长直链 `svip.czzyplay.com`（分段 CDN 如 `jimxtc.com`）；海报代理白名单含 `czzyplay.com`，防 SSRF
- 保留 `v.fengbao14.com` 广告分片过滤（`/video/adjump/`），其他域名维持 302
- 存储层只保存目录、详情和剧集元数据，不保存上游播放页或短期 m3u8；`detailForPlay` 必须实时采集
- 只维护 PostgreSQL 与本地 SQLite 两种存储实现，不再新增其他数据库后端

## 预览环境修复记录（2026-12-09）
- 问题：平台注入的 `PGHOST`/`PGUSER`/`PGDATABASE`/`PGPASSWORD`/`PGDATABASE_URL` 等环境变量导致 `db-layer.mjs` 的 `postgresConfigured()` 返回 true，尝试加载 `pg-store.mjs`，但 `pg` 模块在预览环境不可用，报错 "Cannot find package 'pg'"
- 解决：修改 `run-preview.sh` 使用 `env -i` 完全清空环境变量，仅显式传入必要变量（`HOME`、`PATH`、`VOD_DB_PATH`、`PORT`、`REQUIRE_CARD`、`NODE_ENV`），强制回退到 SQLite
- 验证：健康检查返回 `store:"sqlite"`，管理员登录、片库列表、TVBox 配置、前台页面、后台页面、同源校验、站点设置、广告接口均正常
- 管理员密码：`GSA3829YnfxEJ.w`（已在数据库中设置）

## 常见问题和预防
- **拉取上游代码后必须重装依赖**：`node_modules/` 可能随环境重置消失，缺失时预览报 `Cannot find package 'pg'`、`store:"none"`。修复：`cd dyrs-vod-web && npm install --registry=https://registry.npmmirror.com`
- **`build.sh` 曾硬编码模块清单**，上游新增模块（如 `card-renew.mjs`）会漏拷导致 `dist` 启动报 `Cannot find module`。已改为复制全部非 `*.test.mjs` 的 `.mjs`，新增运行时模块无需改脚本
- **预览端口 5000 常被平台 `MainThread` 进程占用**：`ss -tlnp | grep :5000` 查看后 `kill -9 <pid>`，再启动 `run-preview.sh`
- **预览必须走 `env -i`**：任何继承平台 `PG*`/`DATABASE_URL` 的启动方式都会尝试 PostgreSQL 并在 `pg` 不可用时降级为 `store:"none"`
