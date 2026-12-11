# 更新日志

按日期记录变更，最新的在最上面。这里只写"改了什么、为什么改"，项目的当前状态看 [`PROJECT_MAP.md`](./PROJECT_MAP.md)，架构与部署看 [`README.md`](./README.md)。

版本号只用于平台部署标识，本项目按日期记录。

---

## 2026-12-11

### contentHash 改为必传，秒传不再"看调用方心情"

原来 `contentHash` 是可选的，且**MCP 从头到尾没传过它**——网页上传能秒传，MCP 上传永远秒传不了。秒传命中率因此取决于"调用方有没有实现哈希"，而不是"这份内容是否已在库里"。

- `/api/upload/init`：`contentHash` 缺失或不是 64 位小写十六进制一律 **400**，不再降级成普通上传。大小写与首尾空格在服务端归一。
- MCP `create_upload_link`：`contentHash` 加进必填，schema 带 `pattern`，工具描述写清用 `sha256sum` / `shasum -a 256` / `openssl dgst -sha256` 计算；命中时返回 `deduped=true`、`uploadUrl=null`，工具说明里点明此时不必 PUT。
- 上传页：算不出指纹不再静默留空（那等于保证查不中），改为提示后中止，让用户知道原因。

同时记下一个已知取舍：服务端不重算哈希（重算要把整个对象读进函数，直传就白做了），所以秒传信任调用方的声明。细节见 `PROJECT_MAP.md` 的 §10。

### 修复：秒传可能命中"还在半路"的上传

原来的命中条件只有三条（哈希相同、字节数相同、未过保留期），漏掉了"这份字节是否真的落地"。`begin_upload` 是先建 `files` 行、再让客户端 PUT，中间这段窗口里若有人上传同一份内容，会立刻命中并拿到一条 `ready` 分享——打开就是 404。

- 判定补第四条：该 `blob_key` 必须已有 `status='ready'` 的记录在引用。存在性按 `blob_key` 查（有索引），不用 `file_id`（无索引）。
- 并发兜底分支（`exception when unique_violation`）同样改成用 `exists (... status='ready')` 判 `v_dedup`，不再只看 `v_file.id is not null`。
- 不算秒传也照样能成：沿用同一个 `blob_key`、同样字节 PUT 到同一个键，confirm 后两条记录都能用——判定只省流量，不是正确性来源。

### 清理无调用方代码

写 `PROJECT_MAP.md` 时逐个核对引用关系，发现三处没有任何调用方的代码，一并清掉：

- `claim_download(code, passcode_hash)`——最早那版"只负责原子扣次"的函数，被 `request_download` 整体取代。危险之处在于它是**第二处能把 `download_count` 加一**的地方，且 `security definer` 绕过 RLS，误调是静默的。
- `transfer_count(status, q)`——原本给后台单独取总数，后来总数并入 `admin_transfers_page`，只剩一份重复的筛选条件。
- `makeStore(env)`（`lib/gc.js`）——实际调用处都用 `getBlobStore`。

两个库函数不只在 `schema.sql` 删定义，还各留一句 `drop function if exists`：`create or replace` 只是不再创建，已部署库里那份仍在。退役函数的原因见 `PROJECT_MAP.md` 的 §4。

### 后台口径统一（可用性只有一个定义）

起因是同一个文件在三处显示不同结论：统计说"可下载 0 个"，筛选"可用"却能查到它，徽章还挂绿色"可用"。根因是"这条链接此刻能不能下载"这个判定被内联了四份。

- 新增库函数 `transfer_usable(status, expires_at, download_count, max_downloads)`，`stable` 而非 `immutable`（结果依赖 `now()`）。`transfer_stats.ready`、`admin_transfers_page` 的总数与当页、`request_download` 的扣次闸门，四处全部改调它。
- JS 侧同步收敛为 `isUsable(row)`（`lib/transfer-query.js`），注释里写明它是 `transfer_usable` 的镜像；`/api/file/:code` 的 `downloadable`、后台徽章、`PATCH` 回读全部走它。
- 后台状态筛选从四档（全部/就绪/上传中/停用）收敛为三档：**全部 / 可用 / 不可用**。可用与不可用是互补分区，两者之和恒等于"全部"，数字可对账；`pending`/`disabled` 仍可按列值筛，保留给 MCP。
- 徽章：过期的显示「已过期」，次数耗尽的显示「已用完」（原来是绿色「可用」）。

### 去掉「延期一天」与退款机制

- **退款**：移除下载中断退还次数的整套机制（`downloadTicket`、流包装、`request.signal` 监听、`waitUntil` 事后写库、`refund_download()`）。扣次必须在返回流之前（并发下只能"先扣"），既然只能先扣，就做不到"没送完不算"，于是不再退。`download_count` 语义统一为"发起过几次下载"。
- **延期**：`patch_transfer` 不再接受 `p_expires_at`，也不再顺带推 `files.expires_at`；`PATCH /api/admin/files/:id` 只收 `maxDownloads` 与 `note`；后台移除「延期1天」按钮。保留期由上传时定死——`files.expires_at` 只升不降的设计前提就是"到期时间只由上传决定"。

### 回收与清理

- 过期清理只删 `transfers` 记录，不碰字节：共享判断从删除路径移到 cron 的孤儿对账。
- 批量回收改为对象删除按 key 去重后 8 并发，引用检查与删记录各合成一次；`BATCH=300` 时耗时从分钟级回到十几秒，避免越过 `maxDuration` 被硬杀在中途。
- cron 汇总字段 `freedObjects` 改名 `cleaned`——它统计的是"记录 + 文件行 + 孤儿对象"的混合数量，原名会被误读成字节数。

### 性能：把"读—判—写"合进库函数

PostgREST 每次调用都是一次 HTTPS 往返，延迟随次数线性叠加。上传、下载、后台列表、后台改单条各自的多次往返被合并成单次 RPC（`begin_upload` / `request_download` / `admin_transfers_page` / `patch_transfer` / `confirm_upload` / `hit_rate_limit` / `drop_transfers` / `expire_transfers`），账本见 `PROJECT_MAP.md` 的「往返账本」。

下载路径只保留 `request_download` 快路径，删掉多步兜底；函数缺失一律回 503 而不是降级执行。

### 数据库与工程

- `schema.sql` 按控制台单次执行长度上限切分为 `db/sql/01..08.sql`，新增 `db/split.mjs` 生成器与 `npm run db:check` 同步校验（比对指纹）。切分产物是生成物，不手改。
- 新增 `npm run check`（= `edgeone makers generate-routes`）作为推送前自检。
- 文件元信息独立成 `files` 表，分享记录只引用 `file_id`；同内容（哈希 + 字节数一致）只存一份，命中即秒传。

### 界面

- 后台：顶部导航在登录后把「管理」变成「退出」，工具栏里那个只在登录后出现的退出按钮删除；文件总数去掉"分享条数"副标题；短码可点击跳转下载页。
- 上传页：已选文件放进上传框内避免页面变长，框高保持不变；选中态提示改为两行。
- 下载页：提取码未填满 4 位时下载按钮保持禁用；提取码错误直接给结论，不说明长度与字符集。
- 结果页：显示到期时间、新增复制链接按钮、分享文案带文件名标签。

### 修复

- **构建中断事故**：`cron` 曾改成 `0 * * * *`，违反免费套餐"最短 1 天"限制，构建在 schedule 校验处中止——静态文件照发，但 `routes.json` 不生成，全部云函数与 rewrite 一起消失，表现为"页面正常、每个 `/api/*` 返回首页 HTML"。已还原 `0 2 * * *`，并加 `npm run check` 兜住这类问题。
- `transfer_stats` 的 `ready` 把次数已耗尽的记录算成可下载。
- 批量引用检查的解析：PostgREST 会把 `text[]` 展开成多行。
- 后台搜索改用两次 `ilike` 合并——Data API 客户端没有 `or()`。该问题后来由 `admin_transfers_page` 整体解决。
- 分享链接优先取边缘透传的原始域名，不再返回内部回源域名。
- `outputDirectory` 指定为 `public`，`maxDuration` 迁移到 `cloudFunctions` 顶层。

---

## 2026-12-10

### 起点

- 上传 / 下载 / 短链接的完整链路：预签名直传 Blob、`pending` → `ready` 两阶段、函数流式代理下载。
- 提取码：由服务端生成，统一 4 位小写字母/数字（字符集去掉 `0 o 1 l`），SHA-256 + pepper 存储；形状校验前置于限流。
- 下载时长上限提到 120 秒（`maxDuration` 顶格）。
- 移除早期的 v1 API，只保留云端 MCP 作为程序化入口；MCP 改为可选鉴权——不带 Key 匿名可用，带 Key 才放开列表与删除。
