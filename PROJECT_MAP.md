# 项目地图

> 这个文件描述**项目当前的状态**，不是历史记录。改动代码时请同步更新它。
> 想快速上手、只想读一个文件就动手改代码，读这一份就够；变更历史见 [`CHANGELOG.md`](./CHANGELOG.md)，架构与部署见 [`README.md`](./README.md)。

## 1. 一页速览

一次性文件分享服务。上传 → 拿短链 `/d/<code>` → 到期自动消失。

| 层 | 技术 | 说明 |
|---|---|---|
| 静态站点 | `public/` 下的纯 HTML + ES Module | 无构建步骤，直接由平台托管 |
| 边缘函数 | EdgeOne Makers Cloud Functions（Node 运行时） | `cloud-functions/api/**`，文件路径即路由 |
| 对象存储 | EdgeOne Blob | 预签名 URL 直传，字节**从不**经过函数 |
| 数据库 | PostgreSQL + PostgREST（`MY_PG_URL` 是 `https://.../rest/v1`） | 业务逻辑大量下沉到库函数 |
| 定时任务 | `edgeone.json` 的 `schedules` | 每天一次全量回收 |

两条必须记住的链路：

```
上传：浏览器 ──POST /api/upload/init──▶ 函数 ──rpc begin_upload──▶ PG
      浏览器 ──PUT 预签名URL──────────▶ Blob（字节走这条）
      浏览器 ──POST /api/upload/confirm─▶ 函数 ──store.list 验对象──▶ Blob
                                        └──rpc confirm_upload──▶ PG

下载：浏览器 ──POST /api/download/:code─▶ 函数 ──rpc request_download（校验+扣次）──▶ PG
                                        └──store.get(stream)──▶ Blob ──▶ 响应流
```

核心数据流约束：**文件字节只在浏览器与 Blob 之间流动**，函数只搬元数据和流式代理下载。所以 25MB 上限与 Cloud Functions 6MB 请求体限制互不影响。

## 2. 目录与文件职责

```
edgeone-transfer/
├── edgeone.json              部署配置：outputDirectory、maxDuration、rewrites、定时任务
├── package.json              脚本：dev / deploy / check / db:split / db:check
├── db/
│   ├── schema.sql            ★ 建表 + 全部库函数的唯一来源
│   ├── split.mjs             切分器：schema.sql → db/sql/01..08.sql，并做指纹校验
│   └── sql/01..08.sql        生成物，控制台按序执行；不要手改
├── cloud-functions/
│   ├── api/                  路由层，文件路径 = URL
│   └── lib/                  公共模块，无路由
├── public/                   静态站点
└── .edgeone/                 平台生成的 project.json / routes.json（routes.json 不要提交前手改）
```

`.env` 只在本地/部署使用，不进版本库；变量清单见 README 的「配置环境变量」。

## 3. 数据模型

三张表，全部开启 RLS 且**不加任何 policy**——即 anon / authenticated 全拒，只有服务端 secret key 可访问。浏览器一律走 Cloud Functions。

### `files` — 一个 Blob 一行（文件本身）

| 字段 | 类型 | 语义 |
|---|---|---|
| `id` | uuid PK | |
| `blob_key` | text unique | Blob 对象键，形如 `files/<uuid>` |
| `content_hash` | text | 浏览器算的 sha256，用于秒传 |
| `content_type` / `size_bytes` | | 文件属性 |
| `expires_at` | timestamptz | **字节的生死线**，只升不降 |
| `created_at` / `uploader_ip` | | |

唯一索引 `files_hash_size_idx (content_hash, size_bytes) where content_hash is not null`——同内容只允许登记一次，并发插入由它裁决。

### `transfers` — 一条分享记录

| 字段 | 语义 |
|---|---|
| `code` | 短码，unique，出现在 `/d/<code>` |
| `file_id` | → `files.id`（`on delete set null`） |
| `blob_key` | 冗余一份，删除时不必 join |
| `file_name` / `content_type` / `size_bytes` | 展示用的副本 |
| `status` | `pending` / `ready` / `disabled` / `deleted`（check 约束） |
| `passcode_hash` / `passcode_plain` | 哈希用于校验；明文只给管理后台回看，不进 URL |
| `max_downloads` | 1–10（check 约束） |
| `download_count` | 已**发起**的下载次数 |
| `expires_at` | 记录的生死线，固定上传时刻 + 24h |
| `last_download_at` / `uploader_ip` / `note` | |

### `rate_limit_events` — 滑动窗口计数

`bucket` + `created_at`，由 `hit_rate_limit()` 写入并顺手清出窗事件；cron 删 2 天前的行。

### 关键不变量

1. **`files.expires_at` 只升不降，且只由"上传"决定**（`begin_upload` / `confirm_upload` 两处，都带 `where ... <` 条件）。没有任何后台入口能改它——「延期一天」已移除。
2. **`expires_at` 只管记录，不管字节。** 记录到期删记录，字节要等没人引用且过了 `files.expires_at` 才回收。
3. **`download_count` 是"发起过几次"**，不是"送达几次"。扣次在返回流之前，中断不退。
4. **`status='deleted'` 实际从不写入**：删除走的是物理 `delete`。这个枚举值保留在 check 约束里，`drop_transfer` 之后不存在 `deleted` 行。

## 4. 库函数（`db/schema.sql`）

12 个函数。**`transfer_usable` 是"能不能下载"的唯一权威定义**，任何地方要判断可用性都必须调它。

| 函数 | 语言 | 作用 | 调用方 |
|---|---|---|---|
| `transfer_usable(status, expires_at, download_count, max_downloads)` | sql / stable | 就绪 + 没到期 + 次数未用完 | `request_download`、`transfer_stats`、`admin_transfers_page`(×2) |
| `request_download(code, passcode_hash, ip, ip_limit, code_limit, window)` | plpgsql | 读记录 + 判状态 + 校验提取码 + 两道限流 + 原子扣次，返回 `{ok, reason}` 或 `{ok, row}` | `api/download/[code].js` |
| `begin_upload(code, blob_key, file_name, content_type, size_bytes, hash, passcode_hash, passcode_plain, max_downloads, ttl_seconds, uploader_ip, rate_bucket, rate_limit, window)` | plpgsql | 限流 → 内容去重（秒传）→ 登记 files → 建 transfers；返回 `{ok, code, blob_key, file_id, deduped}` | `api/upload/init.js`、`lib/mcp-tools.js`（复用 init 的 handle） |
| `confirm_upload(code, size_bytes)` | plpgsql | `pending` → `ready`，并把 files 保留期推到该记录的 `expires_at` | `api/upload/confirm.js`、`lib/mcp-tools.js` |
| `admin_transfers_page(page, page_size, status, q)` | plpgsql | 当页 + 总数 + 统计，一次往返 | `lib/transfer-query.js → listTransfers` |
| `patch_transfer(id, max_downloads, note)` | plpgsql | 后台改单条（**不能改 expires_at**） | `api/admin/files/[id].js` |
| `transfer_stats()` | sql | 后台四个统计卡：`files` / `total` / `ready` / `pending` / `expired` / `bytes` | 仅 `admin_transfers_page` 内部 |
| `hit_rate_limit(bucket, limit, window)` | plpgsql | 滑动窗口计数，返回 `{allowed, remaining, retryAfter}` | `lib/rate.js`（管理登录）、`begin_upload`、`request_download` 内部 |
| `transfer_shared(blob_key, exclude_id)` | sql | 这个 Blob 还有没有别的记录在指 | `lib/gc.js → removeTransfer` |
| `drop_transfer(id, blob_key)` | plpgsql | 删记录 + 无引用时删 files 行（对象已由调用方先删） | `lib/gc.js → removeTransfer` |
| `expire_transfers(limit)` | plpgsql | 批量删过期记录（只删记录） | `lib/gc.js → sweepExpired` |
| `drop_transfers(ids[], blob_keys[])` | plpgsql | 批量删记录 + 清无引用 files 行 | `lib/gc.js → removeTransfers` |

### 已退役（只留 drop，不留定义）

退役函数在 `schema.sql` 里只保留一句 `drop function if exists`，不保留 `create`。

| 函数 | 退役原因 |
|---|---|
| `refund_download(code)` | 退款通道取消。它会把 `download_count` 减一，留着就有一条能把次数改回负数的写路径 |
| `claim_download(code, passcode_hash)` | 第二处扣次入口，已被 `request_download` 整体取代 |
| `transfer_count(status, q)` | 总数已并入 `admin_transfers_page` |

**为什么必须显式 drop**：只删 `create` 不够——已部署的库里那份还在，`create or replace` 只是不再创建它。而且记录删除顺序、扣次这类写路径多留一个入口，日后误调是静默的。

### 分段落点

`db/sql/` 按控制台单次执行长度上限（4000 字符）切分，切点跟着函数大小漂移，所以**不要记"第几段是哪个函数"**，改了 `schema.sql` 就 `npm run db:split` 重新看。上限是**含段首表头的整段长度**，`split.mjs` 会预留表头再把语句装进去——这个扣除是后补的，之前段文件实际到过 4108 字符而日志写着"上限 4000"，标称值撒谎比超限更难查。当前最大单条是 `begin_upload`（3904 字符），余量只剩几十字符；再往里加注释它会撞线，`npm run db:split` 会把余量打出来。

## 5. HTTP 接口

路由 = 文件路径。所有接口都在 `cloud-functions/api/` 下。

| 方法 | 路径 | 实现 | 鉴权 | 作用 |
|---|---|---|---|---|
| POST | `/api/upload/init` | `upload/init.js` | 无（IP 限流 10 次/10 分钟） | 校验参数 → `begin_upload` → 须签发预签名上传地址；秒传命中则不签发 |
| PUT | `<uploadUrl>` | — | 预签名 URL 自带 | 字节直传 Blob，不经过函数 |
| POST | `/api/upload/confirm` | `upload/confirm.js` | 无（凭短码） | 校验 `size` → `store.list` 验对象存在 → `confirm_upload` |
| POST | `/api/upload/abort` | `upload/abort.js` | 无（凭短码） | 主动中止，立即回收记录与对象 |
| GET | `/api/file/:code` | `file/[code].js` | 无 | 查元信息，**不扣次数、不需提取码**；`pending` 超时会顺手回收并回 410 |
| POST | `/api/download/:code` | `download/[code].js` | 无（提取码 + 两道限流） | `request_download` 扣次 → `store.get(stream)` → 直接 `new Response(stream)` |
| POST | `/api/admin/login` | `admin/login.js` | 密码 | 换 12 小时管理令牌（5 次/15 分钟/IP） |
| GET | `/api/admin/files` | `admin/files.js` | `Bearer` 管理令牌 | 后台列表，参数 `page` / `pageSize`(≤50) / `status` / `q` |
| PATCH | `/api/admin/files/:id` | `admin/files/[id].js` | `Bearer` | 只接受 `maxDownloads`(1–10) / `note`(≤200) |
| DELETE | `/api/admin/files/:id` | 同上 | `Bearer` | 删对象 → 删记录（顺序不可反） |
| POST | `/api/cron/cleanup` | `cron/cleanup.js` | 无（库内闸门：一天一次，fail-closed） | 全量回收 + 清限流日志；闸门未过或库不可用时回 200 `{skipped}` |
| POST | `/api/mcp` | `mcp.js` | 可选 `X-API-Key` | MCP Streamable HTTP，无状态 |

### 关键契约

**`POST /api/upload/init`** 请求体必带 `contentHash`（文件 sha256，64 位小写十六进制；大小写与空格在服务端归一）。缺失或形状不对回 **400**，不降级——没有哈希就查不了重，秒传命中率会退化成"调用方有没有实现哈希"。返回 `{ code, blobKey, deduped, uploadUrl, expiresAt, uploadExpiresAt, maxDownloads, passcode, shareUrl }`。`deduped=true` 时 `uploadUrl` 为 `null`，客户端直接跳到结果页。请求体里 `passcode` 只接受布尔值——提取码由服务端生成，不接受自定义值。

**配置缺失时的统一口径**：`ADMIN_TOKEN_SECRET` 为空时，带提取码的上传（init）、提取码校验（download）与后台登录（login）一律 **503** 并提示变量名，不做任何降级。公开链接的上传与下载不经过 pepper，照常工作。

**`POST /api/download/:code`** 成功时是 `200` + 字节流，响应头带 `x-downloads-remaining`、`content-disposition`（`filename*=UTF-8''`）、`cache-control: no-store`。失败一律 JSON：

| 状态码 | `reason` | 含义 |
|---|---|---|
| 403 | `bad_passcode` | 提取码错误（响应体带 `requiresPasscode: true`） |
| 404 | `not_found` | 短码不存在或已删除 |
| 409 | `pending` | 上传未完成 |
| 410 | `expired` / `disabled` / `exhausted` | 已过期 / 已停用 / 次数用完 |
| 429 | `rate_ip` / `rate_code` | 触发限流 |

形状不合法的提取码在函数外就被拒（403），**一次库都不查**。

**`GET /api/admin/files`** 返回 `{ items, total, page, pageSize, stats }`。每个 item 由 `toPublicRow()` 整形：`passcode_hash` / `passcode_plain` 被剥离，补 `hasPasscode`、`remainingDownloads`、`expired`、`usable`，管理端额外带 `passcode`（明文）。

**`GET /api/file/:code`** 返回 `{ code, status, fileName, contentType, size, needsPasscode, maxDownloads, remainingDownloads, expiresAt, expired, downloadable }`。`downloadable` 就是 `isUsable(row)`。

## 6. `cloud-functions/lib/` 模块

| 文件 | 导出 | 职责 | 被谁引用 |
|---|---|---|---|
| `config.js` | `getConfig(env)` `MISSING_SECRET` | 常量与配置：25MB、24h、上传 URL 15 分钟、pending 窗口 +5 分钟、API Keys 解析。`tokenSecret` **只读 `ADMIN_TOKEN_SECRET`**，为空时依赖它的路径一律 503 | 几乎所有 api |
| `db.js` | `getDb` `rpcValue` `isMissingFunction` `isPermissionDenied` | PostgREST 客户端；RPC 返回有时是数组有时是对象，`rpcValue` 统一取出；`isMissingFunction` 识别 PGRST202；`isPermissionDenied` 识别 42501（revoke 后没 grant 的指纹） | 全部 |
| `blob.js` | `getBlobStore` | Blob 存储实例（命名空间默认 `transfers`） | init/confirm/download/file/cron/gc |
| `http.js` | `json` `fail` `readJson` `getIp` `methodNotAllowed` `originOf` `serverError` | 响应与请求工具；`getIp` **只认 `eo-connecting-ip`**，取不到落 `unknown`；`serverError` 把库错误留在日志、对外只回通用文案；`originOf` 决定分享链接域名（优先边缘透传 origin，其次 `APP_BASE_URL`） | 全部 api |
| `security.js` | `randomCode` `randomPasscode` `normalizePasscode` `isPasscodeShape` `hashCode` `safeEqual` `signAdminToken` `verifyAdminToken` `requireAdmin` `PASSCODE_LENGTH` | 短码/提取码生成、哈希（pepper = **`ADMIN_TOKEN_SECRET`，唯一来源**）、管理令牌（同一密钥，不回退登录密码） | 各 api |
| `rate.js` | `hitRateLimit(db, bucket, limit, window, { failClosed })` | 包一层 `hit_rate_limit`；库异常默认降级放行（`degraded: true`），传 `failClosed` 则返回 `allowed:false + degraded`（登录与 cron 闸门用它）：猜密码不能放行 | `admin/login.js`、`cron/cleanup.js` |
| `auth.js` | `readApiKey` `resolveAuth` `fingerprint` | MCP 的 API Key 解析；无 Key 也可用（受限） | `mcp.js`、`mcp-tools.js` |
| `gc.js` | `removeTransfer` `sweepExpired` `sweepPending` `removeTransfers` `sweepOrphans` `runFullSweep` | 回收：单条删除（对象优先）、过期/僵尸/孤儿清理；`removeTransfers` 删对象前查一次「批外引用」，秒传并发共用的字节不会被僵尸回收删掉 | `admin/files/[id].js`、`download`、`file`、`upload/abort`、`upload/confirm`（清理）、`mcp-tools`、`cron/cleanup` |
| `files.js` | `newBlobKey` `sweepOrphanFiles` | 生成 `files/<uuid>` 键；回收"无引用且过了 `files.expires_at`"的文件行。单轮内最多 5 遍、每遍 100 条、总预算 60 秒，避免积压排在队尾永远轮不到 | `upload/init.js`、`gc.js` |
| `concurrency.js` | `forEachLimit` `DELETE_CONCURRENCY` | 并发池，对象删除按 8 并发 | `files.js`、`gc.js` |
| `transfer-query.js` | `isUsable` `toPublicRow` `listTransfers` `findTransfer` `findTransferPublic` | 后台与 MCP 共用的查询/整形层。`isUsable` 是 `transfer_usable` 的 JS 镜像；`toPublicRow` **按白名单输出**（`uploader_ip`/`note`/`blob_key` 永不外泄），`findTransferPublic` 供匿名 MCP 读取，`findTransfer`（`select *`）只留给删除路径 | `admin/files.js`、`admin/files/[id].js`、`file/[code].js`、`mcp-tools.js` |
| `mcp-tools.js` | `TOOLS` `toolsFor` `callTool` | MCP 五个工具的定义与实现 | `api/mcp.js` |

**`isUsable` 与 `transfer_usable` 必须同步改。** 库端是权威（统计、筛选、扣次闸门都调它），JS 端只在"只拿到一行数据、发不出 rpc"的地方用（`/api/file/:code` 的 `downloadable`）。改判定条件时两处一起改。

## 7. 前端

| 页面 | 文件 | 脚本 | 作用 |
|---|---|---|---|
| `/` | `index.html` | `assets/upload.js` | 选文件 → 浏览器算 sha256 → `init` → 直传 → `confirm` → 结果页 |
| `/d/:code` | `d.html`（rewrite） | `assets/transfer.js` | 查元信息 → 输入提取码 → `POST /api/download/:code` → `blob` → `<a download>` |
| `/admin` `/admin/` | `admin.html`（rewrite） | `assets/admin.js` | 登录、列表、筛选、改次数、删除 |

共享资源：

| 文件 | 内容 |
|---|---|
| `assets/common.js` | `$` `$$` `formatBytes` `formatDate` `relativeTime` `api()` `copyText` `toast` `escapeHtml` `filenameFromDisposition` |
| `assets/hash.js` | sha256：优先 Web Crypto，http 环境下退回纯 JS 实现 |
| `assets/history.js` | 本地上传记录，`localStorage["edgeone_transfer_history"]`（上限 50 条）；`shareTextOf()` 拼分享文案 |
| `assets/style.css` | 全站样式 |

前端存储键：

- `sessionStorage["edgeone_transfer_admin_token"]` — 管理令牌，关标签页即失效
- `localStorage["edgeone_transfer_history"]` — 上传记录，**只在浏览器**，服务端不存

页面约定：

- 提取码未填满 4 位时下载按钮保持 `disabled`，避免白跑一次请求。
- 上传成功后页面高度不跳；已选文件放在上传框内。
- 后台顶栏的「管理」在登录后变成「退出」（`admin.js` 的 `syncNav()`），工具栏里不再有第二个退出按钮。

## 8. 回收与定时任务

四条通道，前三条保及时性，cron 兜底：

| 通道 | 触发 | 实现 |
|---|---|---|
| 即时回收 | 前端取消或上传失败 → `POST /api/upload/abort` | `removeTransfer` |
| 惰性清理 | 访问 `pending` 且超过 `PENDING_TTL` 的链接 | `file/[code].js` 里 `removeTransfer` 后回 410 |
| 搭车清理 | 每次新上传时并行清 3 条僵尸 | `upload/init.js` 调 `sweepPending` |
| 全量对账 | 每天 `0 2 * * *`（Asia/Shanghai）→ `POST /api/cron/cleanup` | `runFullSweep` |

`runFullSweep` 依次跑 `sweepExpired` → `sweepPending` → `sweepOrphanFiles` → `sweepOrphans`，返回：

```json
{ "ok": true,
  "expired": { "scanned": 0, "removed": 0 },
  "pending": { "scanned": 0, "removed": 0 },
  "files":   { "scanned": 0, "removed": 0 },
  "orphans": { "skipped": false, "scanned": 0, "deleted": 0, "failed": [], "activeKeys": 0 },
  "missing": false,
  "removed": 0,
  "cleaned": 0 }
```

- `missing: true` → 批量函数没装，`cleanup.js` 回 **503** 而不是 `ok:true`。"今天没有过期记录"和"清理整体失效"必须能区分。
- `cleaned` 是"记录 + 文件行 + 孤儿对象"的混合计数，**单位不同，不是释放字节数**。
- `sweepOrphans` 在三种情况下**整轮跳过删除**：索引读不出来、索引为空、以及在用的 key 超过 `MAX_PAGES × KEY_PAGE`（5 万，此时 `collectActiveKeys` 返回 `truncated:true`）。后一条尤其重要——读到的只是子集，剩下的 key 会被逐个判成孤儿。
- 删除前对候选 key 再回查一次 `transfers` + `files`（每批 100 个，两表并行）。快照与删除之间隔着几十秒，期间新登记的文件不在快照里；回查把窗口压到毫秒。查不出来就整页跳过，宁可留垃圾。

## 9. 往返账本（性能）

PostgREST 每次调用 = 一次 HTTPS 往返，边缘到库跨区域，延迟随次数线性叠加。所以"读—判—写"能在一个事务里做完的都写成了库函数。

| 库函数 | 替代往返 | 说明 |
|---|---|---|
| `begin_upload` | 7 → **1** | 限流、去重、登记文件、建记录 |
| `request_download` | 3–6 → **1** | 判状态、验提取码、两道限流、原子扣次 |
| `admin_transfers_page` | 3 → **1** | 当页 + 总数 + 统计 |
| `patch_transfer` | 2 → **1** | 改字段 + 回读 |
| `hit_rate_limit` | 2 → **1** | 计数与写入同一条语句 |
| `transfer_shared` + `drop_transfer` | 4 → **2** | 中间必须夹一次 Blob 删对象 |
| `drop_transfers` | 3N → **N+2** | 对象删除按 key 去重后 8 并发 |
| `expire_transfers` | N → **1** | 只删记录 |

压不下去的两处是平台边界（库看不见对象存储）：confirm 要 `store.list` 验对象（2 次），删除要先删对象再删记录（2 次）。

`cron` 的 `BATCH=300`：逐条串行时 300 × 约 0.9s ≈ 270s，会越过 `maxDuration` 120s 被硬杀在中途，留下"记录还在、对象已删"的鬼记录。并发是必需的，不是优化。

## 10. 不变量与平台陷阱

**「能不能下载」只有一个定义。** 库端 `transfer_usable`，JS 端 `isUsable` 镜像。历史上这段条件被内联过四份，导致过"统计说 0、筛选说 1、徽章说可用"三处互相矛盾。新增任何需要判断可用性的地方，调它们，不要重写条件。

**秒传命中要同时满足四件事**：`content_hash` 相同、`size_bytes` 相同、那行 `files` 的 `expires_at > now()`，**且该 `blob_key` 已有 `status='ready'` 的记录在引用**。命中时记录直接写成 `ready`，不签发上传地址、不需要 PUT、也不需要 confirm——这是唯一能把整条上传链路省掉的路径。`contentHash` 因此在接口层是必传参数；缺了它，这份内容永远不会被查到。

第四条容易被当成多余：`begin_upload` 是**先建 `files` 行、再等客户端 PUT**，中间那段窗口里这行 `files` 已经存在、但对象还没落地。少了它，此时有人上传同一份内容就会命中，拿到一条 `ready` 分享——打开即 404。并发路径同理：`exception when unique_violation` 兜底那条分支也用 `exists (... status='ready')` 判 `v_dedup`，不再只看 `v_file.id is not null`。存在性一律按 `blob_key` 查（`transfers` 上有索引），不用 `file_id`（无索引，会退化成顺序扫描）。

不算秒传也无妨：沿用同一个 `blob_key`、同样字节 PUT 到同一个键，confirm 之后两条记录都能用。判定只是省流量，不是正确性来源。

**秒传信任调用方给的哈希。** 服务端不重算——重算意味着把整个对象读进函数，等于把"字节直传"的意义抹掉。所以哈希是**声明**而不是**验证**：调用方算错或造假，会让后来上传同一内容的人拿到错误字节。自建单租户场景可接受，公开多租户部署时这是必须补的一环。

**定时任务带不了自定义请求头。** `edgeone.json` 的 `schedules` 只支持 `path` / `method` / `payload` / `timezone`（官方文档）。所以"配 `CRON_SECRET` 校验 `x-cron-secret`"这条路是死的——配了它就等于让每天的清理永远 401（这个坑踩过：从上线起一次没跑成功）。现在改用库内"一天一次"的闸门（`failClosed`：库不可用时直接跳过，不做全量 sweep）。

**客户端 IP 只认 `eo-connecting-ip`。** 曾经按 `eo-connecting-ip` → `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for` 回退，后三个客户端可自写；一旦边缘没覆盖它们，换个头的值就是新身份，上传配额与提取码限流一起失效。实测 EdgeOne 会覆盖这些头，但代码不该依赖"平台恰好覆盖了"。取不到落 `unknown` 桶，调用方对 `unknown` 放宽 3 倍配额。

**库函数默认对 PUBLIC 可执行。** `create function` 会把 `EXECUTE` 授给 `PUBLIC`，而这批函数全是 `security definer`——绕过 RLS。表开 RLS 只挡"直接读写表"，挡不住 RPC。所以 `schema.sql` 末尾有 `revoke execute on all functions in schema public from public`（用 `PUBLIC` 而不是 `anon`/`authenticated`，后两个角色在 Makers 的库里不存在）。**线上真踩过这个坑**：revoke 之后上传报「写入记录失败」、后台登录报 503，而 `GET /api/file/<code>` 照常 200——这个指纹（表查询正常、所有 RPC 报 42501）就是"少了一句 grant"，因为 PostgREST 连接的角色不是函数 owner。角色用 `select usename, application_name, count(*) from pg_stat_activity where usename is not null group by 1,2` 查（`application_name` 不是 `psql`/`console` 的那些，通常是连接池），再 `grant execute on all functions in schema public to <role>`。代码侧现在能自解释：`isPermissionDenied` 把这类错误回 **503 并指向 `db/sql/08.sql` 末尾**，而不是笼统的"写入记录失败"。

这个 `grant` **只覆盖执行那一刻已存在的函数**：`alter default privileges ... revoke execute on functions from public` 管的是"以后新建的函数默认不开放"，但没有对应的 grant，于是下次往 `schema.sql` 里加函数、部署之后**只有新加那一支**回 42501，已存在的一个都不受影响——这种"单个接口坏、其它全好"的表现比全站故障更难联。`08.sql` 末尾的 DO 块现在把这两句一起做了。

**角色是 `authenticator`，不是 `admin`。** 这个库只有两个非系统角色：`pgdb_<id>_admin`（跑 DDL 的那个）与 `pgdb_<id>_authenticator`（Supavisor 连接池的登录角色）。客户端不直连库，全部经 Supavisor 转发，PostgREST 每条请求的 effective role 就是后者；前者是 owner，对自己的函数有隐含 `EXECUTE`，撤不掉也不受 revoke 影响。所以"revoke 之后还报 42501"这件事本身就说明 effective role 不是 owner。DO 块按 `application_name like 'Supavisor%'` 认这个角色，不把项目前缀写死进仓库（换部署就错）。

**`pg_stat_activity.usename` 不是 effective role。** 实测同一个 `POST /rest/v1/rpc/transfer_stats`：带 publishable key 返回 `42501 permission denied for schema public`，带 secret key 返回 200 + 真实计数。也就是说 PostgREST 按 API Key 的类型切换角色，`usename` 只是登录角色，权限检查用的是切换之后那个。两个直接后果：判断该给谁 `grant execute` 时不能按 `usename` 或连接池名去猜（会授偏，症状是重新执行一遍 08 段接口又坏了）；真正挡住 publishable key 的是 `USAGE ON SCHEMA public`，不是 `revoke execute` —— 没有 USAGE 的角色给了 EXECUTE 也调不到。`08.sql` 末尾的 DO 块因此按 `rolcanlogin and not rolsuper and has_schema_privilege(rolname,'public','USAGE')` 授权。

**推送前必须 `npm run check`。** 它跑的是 `edgeone makers generate-routes`，会校验套餐约束。`edgeone validate` 只查 JSON 结构，**不查套餐限制**——拿它当构建预演会漏掉真正的拦截点。

**免费套餐 cron 最短间隔 86400 秒。** 写成 `0 * * * *` 会让构建在 schedule 校验处中止：静态文件照发，但 `routes.json` 不生成，**云函数与 rewrite 一起消失**。表现不是 5xx，而是"页面正常、每个 `/api/*` 返回首页 HTML"。

**升级顺序：先跑 SQL，再推代码。** 接口只走库函数，函数缺失就 503，没有降级分支。反序的代价是用户在窗口期看到"服务正在升级"。

**Provider 为 `Github` 的项目不能用 CLI 直接部署。** `edgeone makers deploy` 会报 `This project type does not support direct folder or zip file deployment`，只能推 `main` 触发构建（约 1–2 分钟生效）。

**验证线上是哪一版**：比对静态资源 md5（`curl <站点>/assets/admin.js | md5sum` 对本地），比等构建日志快。若静态是新的但接口异常，先怀疑 `routes.json` 没生成。

**删除顺序不能反。** 记录是对象的唯一索引，先删记录会让对象失去索引、永远回收不到。

**`new Response(stream)` 在 Node 运行时可用**，Blob 的流可以直接当 body，不需要包装层（当初包装是为了监听中断退次，退款移除后那层就多余了）。

**给 `files.expires_at` 加新入口要谨慎。** 只升不降的写法（`where f.expires_at < v_xxx`）是所有共享判断成立的前提；一旦允许下调，`sweepOrphanFiles` 的闸门就失去意义。

**切分器按字符计、`wc` 按字节计。** 中文 3 字节/字，一段报 4100 字符时 `wc -c` 会是 4800+ 字节，别拿字节数去比 4000。

## 11. 常见改动怎么落

**改数据库逻辑**

1. 只改 `db/schema.sql`（唯一来源），不要动 `db/sql/`。
2. `npm run db:split` → `npm run db:check`。
3. 在控制台按 `01 → 08` 顺序执行（全部 `create or replace`，可整段重跑）。
4. 再推送代码。

**加一个接口**

1. 在 `cloud-functions/api/` 下按路径建文件，导出 `onRequest({ request, params, env })`。
2. 用 `lib/http.js` 的 `json` / `fail` / `readJson`，不要自己拼 `Response`。
3. 需要多步读写的，先看能不能下沉成一个库函数（见 §9），别在函数里串行发多次 rpc。
4. 更新本文件 §5 与 `API.md`。

**改前端**

无构建步骤，直接改 `public/` 下的文件；共享工具放 `common.js`，别在页面脚本里重复实现格式化/请求。

## 12. 已知遗留

| 项 | 状态 | 说明 |
|---|---|---|
| `transfers.status = 'deleted'` | 从不写入 | 删除是物理 `delete`；枚举值仅存于 check 约束。多处查询里保留 `status <> 'deleted'` 是防御性写法 |
| `db/sql/` 段边界 | 随函数大小漂移 | 不要引用"第 N 段"，改完重新切 |
| `files.js` 与 `gc.js` 的职责重叠 | 可接受 | 前者管 file 行与对象，后者管记录与对象，两者都调用对象存储；拆得不够干净但不影响正确性 |
| `size_bytes` 是**上传方声明值** | 已知取舍 | 25MiB 是平台对单对象的硬上限（实测 26MB 的 PUT 直接 550 reset），所以"声明 1KB、实存 25MiB"最多让统计偏小 25MiB。`createUploadUrl` 没有 `maxSize` 参数，`store.list()` 也只返回 `key`/`etag`（没有 size），想拿真实大小只能把对象完整读一遍 |
| 秒传等于"哈希+大小即凭据" | 已知取舍 | 知道某文件的 sha256 与字节数，就能为自己建一条指向他人字节的 ready 链接。内容寻址的固有代价，自建单租户场景接受 |
| 无提取码的公开链接不限流 | 有意为之 | 下载次数本身就是限制（1–10 次），再加一道限流只会拦住真正要发文件的人 |
| `transfers.size_bytes` 在 confirm 时被客户端值覆盖 | 已知 | 与上一条同源：拿不到真实大小。`files.size_bytes`（秒传匹配用）不受影响 |
| `eo-connecting-ip` 缺失时全站共用一个 `unknown` 桶 | 已知取舍 | 生产上该头由平台注入（实测换头无法绕过限流），所以只在换平台、自建反代、本地 dev 时发作。此时全站共享 30 次/10 分钟；这个代价值得付，因为另一条路（多信一个可伪造头）等于没有限流 |
| 全量清理一天最多一次 | 有意为之 | 匿名者把额度用掉，跑的还是同一轮清理，他不损失什么、服务器也不多做。设成一天而不是一小时，是为了不让人把 `store.list()` 全量遍历从 1 次/天抬到 24 次/天。分桶按上海日历日（`cron:cleanup:<yyyy-mm-dd>`）而非滚动窗口——滚动窗口会让一次上午的手工触发把次日 02:00 的调度挤掉。代价是失败要等次日，期间靠 init 的 piggyback 与就地回收兜着 |

2026-12-11 已清理的无调用方代码（`claim_download`、`transfer_count`、`makeStore`）见 §4「已退役」。

## 13. 相关文档

| 文件 | 什么时候读 |
|---|---|
| [`README.md`](./README.md) | 想部署、想了解它是什么 |
| [`API.md`](./API.md) | 要接 MCP 客户端、写调用脚本、看请求/响应字段 |
| [`CHANGELOG.md`](./CHANGELOG.md) | 想知道某个设计为什么被改掉 |
| 本文件 | 要改代码，想知道改哪里、会影响谁 |

**改代码时请同步更新本文件。** 最容易过期的几处：§4 函数调用方、§5 接口契约、§6 模块引用关系、§12 已知遗留。
