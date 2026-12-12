# 更新日志

按日期记录变更，最新的在最上面。这里只写"改了什么、为什么改"，项目的当前状态看 [`PROJECT_MAP.md`](./PROJECT_MAP.md)，架构与部署看 [`README.md`](./README.md)。

版本号只用于平台部署标识，本项目按日期记录。

---

## 2026-12-12

### 二轮审计：僵尸回收会删掉别人正在用的字节

`removeTransfers` 对每个 key 无条件 `store.delete`，注释的前提是"pending 记录的 blob_key 都是 init 时新建的、不可能共用"。这个前提在并发下不成立：同一份内容在第一次上传还没 confirm 时再传一次，`begin_upload` 的 `unique_violation` 分支会读回已存在的 `files` 行、再用它的 `blob_key` 插一条 pending 记录（`v_dedup` 为 false）。于是 A 已 ready 的字节与 B 的半路记录共用一个 key —— B 放弃上传，20 分钟后僵尸回收就把 A 的文件删了。这不是回收垃圾，是**数据丢失，且不可恢复**。

而且触发面被放大过：init 每次顺带带走 3 条僵尸（`PIGGYBACK_SWEEP`），这条路径每天都在被高频执行。

修法不是"pending 一律不删字节"（那会让取消上传的字节一直留到 `files.expires_at`，等于多占 24 小时），而是删对象前先查一次"这批记录之外还有谁在用这个 key"：一次 `in` 批量查询（每 100 个 key 一批），有外人引用就只删记录、字节留下；查不出来就整批不动——留垃圾只占空间，删错了不可恢复。

### 修复：签发失败时的"立刻回收"其实是空操作

`init.js` 传的是 `result.file_id`，那是 **`files.id`**，而 `removeTransfer` 要的是 `transfers.id`。传错之后 `transfer_shared(K, files.id)` 恒为真（那条记录的 id 当然不等于 `files.id`，于是"有人在用"成立）→ 跳过删对象；`drop_transfer` 的 `where id = p_id` 又匹配不到任何行 → 记录也留着。整次调用返回成功，实际一条都没删。

现在按短码把记录读回来再删。只在签发失败的路径上多一次读库，换掉的是静默空转。

### 修复：`db:check` 在任何全新 clone 上必然失败

`split.mjs` 直接按工作副本的字节算指纹，而 Windows 工作副本是 CRLF、仓库存的是 LF（`.gitattributes` 里 `* text=auto eol=lf`）。同一份文件于是有两个指纹：LF 版 `4499340fd5af`、CRLF 版 `597eda21365b`，而提交进去的 `db/sql` 带的是后者。CR 还会让每条语句多算一个字符，段边界跟着漂，"重新切分"产生一份无意义的大 diff。

现在读入即 `replace(/\r\n/g, "\n")`，指纹、切分、写出全走 LF。顺带的好处：`begin_upload` 从 3904 降到 3792 字符，额度余量从 6 变成 118。

### 修复：授权 DO 块会授偏角色

上一版按 `pg_stat_activity` 里 `application_name like 'Supavisor%'` 的 `usename` 授权。实测这个假设是错的：同一个 `POST /rest/v1/rpc/transfer_stats`，带 **publishable** key 返回 `42501 permission denied for schema public`，带 **secret** key 返回 `200` + 真实计数——PostgREST 按 API Key 的类型切换角色，`usename` 只是登录角色，参与权限检查的是切换之后那个。

改成反问"谁本来就能进这个 schema"：`rolcanlogin and not rolsuper and has_schema_privilege(rolname,'public','USAGE')`。能进才谈得上执行权，没有 USAGE 的角色给了 EXECUTE 也调不到（publishable key 那条路正是被 USAGE 挡住的，不是被 `revoke execute` 挡住的——这点之前说反了）。一个都匹配不上时 `raise exception`，不静默跳过。

### 调整：全量清理改成一天一次

库内闸门从"一小时最多一次"改成"一天一次"。匿名者把额度用掉，跑的还是同一轮清理，他不损失什么；但一小时一次意味着匿名可以把 `store.list()` 全量遍历从 1 次/天抬到 24 次/天，那是可放大的资源消耗。同时把闸门改成 `failClosed`：库不可用时这轮清理本来也跑不动，放行只会让每次调用白跑一遍对象存储。

分桶按上海日历日（`cron:cleanup:<yyyy-mm-dd>`），不是滚动 24 小时。这点是实测出来的：滚动窗口下上午十点手工 curl 一次，下一次允许时间就被推到次日十点，于是次日 02:00 的平台调度被跳过——一天没清理。按日期分桶是"每天一个额度"，今天的额度用掉不影响明天 02:00。

### 其它（低危）

- `hash.js` 的 `fileHash` 不再吞异常返回空串。那段注释写的"服务端把空串当成没提供指纹，走普通上传"早就不存在了——`init` 现在缺指纹直接 400，于是"返回空串"等于把失败推给服务端，用户看到一句和文件无关的报错。调用方 `upload.js` 的 `try/catch` 本来就是为抛异常写的，现在才真正生效。
- `runFullSweep` 新增 `incomplete`：`sweepOrphanFiles` / `sweepOrphans` 被跳过（索引读不出、为空或截断）时，cron 之前仍只报 `ok:true`，等于把"没跑完"读成"今天没有垃圾"。
- `keysUsedByOutsiders` 查引用失败时整批放弃删除，与 `removeTransfer` 的口径一致。

### 明确不改

- **`eo-connecting-ip` 缺失时全站共用一个桶**：生产上该头由平台注入（实测换头无法绕过限流），只在换平台/自建反代时发作。多信一个可伪造头等于没有限流，宁可共用。
- **`originOf` 优先信 `x-forwarded-host`**：只影响发起者自己拿到的 `shareUrl`，且已有 `INTERNAL_HOST` 拦内部域名。
- **`confirm` 用客户端声明的大小覆盖 `transfers.size_bytes`**：拿不到真实大小的同源取舍，`files.size_bytes`（秒传匹配用）不受影响。

### 安全加固：撤销库函数的匿名执行权

`schema.sql` 结尾的注释一直写着「这里显式撤销匿名角色权限，避免误开放」，但**实现里只有三句 `enable row level security`，一句 `revoke` 都没有**。`create function` 默认把 `EXECUTE` 授给 `PUBLIC`，而这批函数全是 `security definer`——以 owner 身份运行，完全绕过 RLS。表开 RLS 只挡"直接读写表"，挡不住 `POST /rest/v1/rpc/<name>`。

补上两条 SQL：`revoke execute on all functions in schema public from public`，以及 `alter default privileges ... revoke execute on functions from public`。用 `PUBLIC` 而不是 `anon` / `authenticated`——后两个是 Supabase 的约定，Makers 的库里不存在，写了会直接报 role does not exist。

实测确认当前部署的 PostgREST 有 API Key 网关（匿名 `GET /rest/v1/transfers` 回 401），所以这条不构成在野漏洞；但它把"注释骗人"改成了"注释与实现一致"，而骗人的注释比缺失的防御更危险。

**执行后必须自测一次上传/下载/后台列表**：若全部 503，说明 PostgREST 角色不是函数 owner，需按 `db/sql/08.sql` 末尾的提示 `grant execute ... to <role>`。

### 事故与修复：`revoke` 之后全部 RPC 报 42501

上面那个"自测一次"执行完就立刻应验了：上传提示「写入记录失败」，后台登录 503。

指纹很干净——`GET /api/file/<code>` 照常 200，`POST /api/upload/init` 500，`POST /api/admin/login` 503。表查询走 PostgREST 正常、只有 RPC 挂，说明不是库挂了，是**函数执行权**没了：`revoke ... from public` 把除 owner 之外的所有角色一起撤了，而 PostgREST 连接的角色不是这批 `security definer` 函数的 owner。`security definer` 只管"函数内部以谁的身份访问表"，管不了"谁能调它"——那道检查发生在函数入口。

恢复就一句：

```sql
select usename, application_name, count(*) from pg_stat_activity
 where usename is not null group by 1,2 order by 1;   -- 找连接池那个角色
grant execute on all functions in schema public to <role>;
```

代码侧补了三处，让这个故障自己说清原因，而不是让人从"写入记录失败"倒推：

- `lib/db.js` 新增 `isPermissionDenied`（`42501` 或 `permission denied` 文案）。
- `upload/init.js`、`upload/confirm.js`、`download/[code].js` 识别后回 **503** 并写明「请按 `db/sql/08.sql` 末尾的说明为应用角色授权」。503（配置没到位）与 500（真故障）分开，免得把配置问题当成数据库故障去查。

### 修复：切分额度算错了 108 个字符

`split.mjs` 的 `packUnits` 只保证"语句拼接后 ≤ 4000"，**没扣每段的表头**，于是 `01/03/05.sql` 实际是 4108 / 4093 / 4023 字符，日志却一直写着"上限 4000"。现在预留 `HEADER_RESERVE` 再把语句装进去，表头也压成一行；每段（含表头）都真的 ≤ 4000，`06.sql` 那类贴不进去的风险随之消失。

日志同时打出**含表头后的余量**：`begin_upload` 是 3904 字符，余量只剩几十——它的头注释因此收敛到五行，四条件与"按 `blob_key` 查"的结论留下，推导过程挪到 `PROJECT_MAP.md` §4/§10。

### 修复：定时清理从上线起就没成功执行过

`cleanup.js` 只认 `x-cron-secret` 头，而 `edgeone.json` 的 `schedules` 按官方文档**只能带 `path` / `method` / `payload` / `timezone`，带不了自定义请求头**。也就是说 `CRON_SECRET` 一配，平台每天 02:00 那次调用必然 401——过期记录清理只靠 init 的 piggyback（每次 3 条）和有人打开链接时的就地回收在撑，孤儿对账一次没跑过。

改法不是把密钥塞进 `payload`（仓库是公开的），而是换掉鉴权模型：清理是幂等的，真正要防的只有"匿名狂刷消耗资源"，于是用库内闸门 `hit_rate_limit('cron:cleanup', 1, 3600)`——一小时最多一次，谁触发都一样；漏跑一次一小时后还能重试。顺带只允许 POST（原来允许 GET，405 文案却写着"仅支持 POST"）。

`CRON_SECRET` 从此不再读取，README 里标为弃用。

### 修复：孤儿对账可能删掉正在使用的文件

`collectActiveKeys` 跑满 `MAX_PAGES × KEY_PAGE`（5 万）就退出，把子集当全集用——超过 5 万条记录之后，剩下的 key 会被逐个判成孤儿删除。现在返回 `{keys, truncated}`，`sweepOrphans` 见到 `truncated` 整轮跳过。

同一函数还有三处加固：分页加 `order by id`（`.range()` 不排序时前后页会重叠或漏行）；删除前对候选 key 再回查一次 `transfers` + `files`（快照与真正删除之间隔着几十秒，期间新上传的文件不在快照里）；回查失败就整页跳过。

### 修复：`ADMIN_TOKEN_SECRET` 与登录密码脱钩，改为必填

`tokenSecret` 原来写成 `env.ADMIN_TOKEN_SECRET || env.ADMIN_PASSWORD`，而它同时是管理令牌的签名密钥和提取码哈希的 pepper。后果是**改登录密码会让所有已发出链接的提取码变成"提取码错误"**，且没有任何地方会报出来。

现在只读 `ADMIN_TOKEN_SECRET`：为空时，带提取码的上传/下载与后台登录一律 503，不做无 pepper 的比对（那等于把配置错误伪装成"对方输错了"）。公开链接的上传与下载不经过 pepper，不受影响。

迁移注意：若线上该变量还没配，先在控制台把它设成与当前 `ADMIN_PASSWORD` **相同的值**——pepper 不变，历史提取码继续有效；之后再择机换成独立随机串（那时才让历史链接的提取码失效）。

### 修复：限流不再信任可伪造的 IP 头

`getIp` 原来按 `eo-connecting-ip` → `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for` 依次回退。后三个客户端能自己写；实测 EdgeOne 会覆盖它们（换 XFF、伪造 `eo-connecting-ip`/`x-real-ip` 均无法绕过限流），但代码不该依赖"平台恰好覆盖了"。现在只认 `eo-connecting-ip`，取不到统一落 `unknown` 桶，`unknown` 桶的配额放宽 3 倍，免得平台内部调用或本地开发把正常用户挤掉。

### 修复：匿名 MCP 不再泄漏上传者信息

`get_transfer` 免鉴权可调，而它走的是 `findTransfer`（`select("*")`）+ `toPublicRow`（只剥 `passcode_*`），于是任何拿到分享链接的人都能读到 `uploader_ip`、`note`、`blob_key`、`file_id`。

`toPublicRow` 改成**按白名单输出**（表里以后加列也不会自动外泄），并新增 `findTransferPublic` 只取公开字段给 MCP 用；`findTransfer`（整行）只留给需要 `blob_key` 的删除路径。

### 其它

- 匿名接口不再直出 `error.message`（新增 `http.serverError`：详情进日志、对外一句通用文案）。涉及 init / confirm / abort / file / download。
- 下载响应补 `x-content-type-options: nosniff`。
- `edgeone.json` 新增 `headers`：`X-Frame-Options: DENY`、`Referrer-Policy: strict-origin-when-cross-origin`。
- 管理登录限流改为 fail-closed：库不可用时回 503，而不是放行让密码可无限猜。
- init 签发上传地址失败时，先回收刚写入的 pending 记录再回 500，不再让它空等 20 分钟。
- `sweepOrphanFiles` 单轮内最多跑 5 遍（每遍 100 条、总预算 60 秒），超过 100 条/天的积压不会再永远排在队尾。

### 明确不修（评估后接受）

- **25MB 上限只校验声明值**：实测平台对单对象有 25MiB 硬上限（26MB 的 PUT 直接被 550 reset），`createUploadUrl` 又没有 `maxSize` 参数、`store.list()` 也不返回 size。"声明 1KB、实存 25MiB"最多让统计偏小，不值得为它每次确认多读一遍字节。
- **秒传 = 哈希+大小即凭据**：知道 sha256 与字节数就能建一条指向他人字节的链接。概率与前提都太苛刻，属于内容寻址的固有代价。
- **公开链接不限流**：下载次数本身就是限制，再加一道只会拦住真正要发文件的人。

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
