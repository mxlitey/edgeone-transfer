# 临时文件中转站

> 基于 EdgeOne Makers 的一次性文件分享服务：上传文件、拿到短链接、到期自动消失。

[![License: MIT](https://img.shields.io/badge/license-MIT-3da639.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-EdgeOne%20Makers-0052D9.svg)](https://edgeone.ai/products/makers)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-339933.svg)](https://nodejs.org)
[![Files](https://img.shields.io/badge/file%20size-%E2%89%A4%2025MB-orange.svg)](#限制)

很多场景只需要传一个文件给对方：一份合同、一段日志、一个安装包。用网盘太重，用即时通讯会被压缩、会过期、还留在聊天记录里。这个项目只做一件事——给文件一个 24 小时内有效、限制下载次数、可加提取码的短链接。

没有账号体系，没有文件管理空间，也没有"永久保存"。**到期即删除**是设计前提，不是可选配置。

## 特性

- **单文件 25MB 上限** — 前端选中即校验，后端独立复核
- **下载次数 1–10 次**（默认 2）— 由 PostgreSQL 原子扣减，并发下不会超发
- **提取码可选（默认开启）** — 服务端生成 4 位小写字母/数字（不含易混淆的 `0 o 1 l`），SHA-256 + pepper 存储；明文另存一份供管理员回看，不进 URL
- **有效期固定 24 小时** — 到期后链接自动失效，存储由定时任务回收
- **同内容只存一份** — 文件信息单独成表（`files`：指纹、类型、大小、上传/到期时间），分享记录用 `file_id` 引用它。上传前在浏览器算 sha256，命中已有文件就直接复用、跳过上传；最后一个引用消失才真正删除
- **内置限流** — 网页与匿名 MCP 共用 10 次/10 分钟/IP；持 API Key 的 MCP 调用不限流
- **扣次先于发送** — 次数在返回字节流之前原子扣掉（并发下必须如此），中断不退还，`download_count` 记的是"发起过几次"
- **管理后台** — 查看全部文件（文件总数与占用空间都按文件元数据表 `files` 算，不看分享条数）、按「可用 / 不可用」筛选、调整次数上限、删除
- **本地上传记录** — 上传完成后在浏览器 localStorage 记一笔（文件名、短码、提取码、到期时间），刷新或关页面还能找回；只存在本机，服务端不存
- **提取码没填完不能点下载** — 需要提取码的文件，输入框未填满 4 位时下载按钮保持禁用，避免白跑一次请求
- **云端 MCP** — AI 客户端与脚本可签发上传地址、查询、删除；端点就在站点上，无需本地进程，也可免 Key 匿名使用

## 快速开始

```bash
git clone https://github.com/mxlitey/edgeone-transfer.git
cd edgeone-transfer
npm install
npx edgeone makers dev
```

本地起服务后访问 `http://localhost:8088`（端口以 CLI 输出为准）。首次运行需要先配置数据库与环境变量，见 [部署](#部署)。

## 工作原理

| 组件 | 职责 | 关键点 |
|---|---|---|
| **Blob** | 文件本体 | 预签名 URL 直传，文件字节从不经过函数 |
| **PostgreSQL** | 元数据、限流计数、回收索引 | `request_download()` 一次往返完成校验、限流与自增 |
| **Cloud Functions** | 签发、校验、流式代理下载 | Blob 无公开下载地址，下载必须经函数 |
| **Schedules** | 兜底回收 | 每天清理过期记录、僵尸上传与孤儿对象 |

上传分两步：先写入 `pending` 记录并签发上传地址，客户端直传成功后调用 `confirm`，确认 Blob 中确实存在该对象才转为 `ready`。**文件字节始终在浏览器与 Blob 之间流动**，函数只处理几十字节的元数据——这样 25MB 的上限与 Cloud Functions 6MB 请求体限制互不相干。

## 部署

### 前置条件

- 一个 [EdgeOne Makers](https://edgeone.ai/products/makers) 项目（免费版即可）
- PostgreSQL 数据库（Beta 阶段需在控制台申请开通）

### 0. 推送前自检

`edgeone validate` 只校验 JSON 结构，**不检查套餐限制**；真正会拦下来的是路由生成：

```bash
npm run check     # = edgeone makers generate-routes
```

它同时校验配置合法性与套餐约束（比如定时任务的最短间隔）。跳过这步的代价很高：构建会在 schedule 校验处中止，静态文件照样发得出去，但 `routes.json` 不生成——**所有云函数与 rewrite 规则一起消失**，线上表现是"页面正常、每个接口都返回首页 HTML"。

### 1. 初始化数据库

1. 控制台 → 存储 → PostgreSQL → 创建数据库。
2. 进入数据库 → **SQL 编辑器**，按顺序执行 [`db/sql/01.sql`](./db/sql) … `08.sql`。
   控制台编辑器对单次执行的文本长度有上限，整份 `schema.sql` 已经贴不进去，所以按语句边界预先切好了。
3. 数据库详情 → **项目绑定** → 选择本项目，确认变量前缀为 `MY_PG`。
4. **重新部署**，否则环境变量不生效。

绑定后会注入 `MY_PG_URL` 与 `MY_PG_SECRET_KEY`，无需手动填写。

`schema.sql` 是幂等的（`create table if not exists` + `create or replace function` + 回填前先判断），所以**已有部署升级时也要再执行一次**。它会：

- 建/补 `files`（一个 Blob 一行：`blob_key`、`content_hash`、`content_type`、`size_bytes`、`created_at`、`expires_at`）
- 建/补 `transfers.file_id` 外键，并把存量记录按 `blob_key` 归并回填到 `files`
- 补 `passcode_plain` 列（提取码明文，仅管理端可见）
- 重建 `transfer_stats()`：`files` 是 Blob 里的真实文件数（去重后），`total` 是分享条数，占用空间也只算一份
- 新增一次往返的业务函数：`begin_upload()`（上传）、`request_download()`（下载）、`admin_transfers_page()`（后台列表）、`patch_transfer()`（后台改单条）、`confirm_upload()`、`hit_rate_limit()`（限流）、`transfer_count()`、`transfer_shared()` / `drop_transfer()`（删除）

**分段文件是生成物，不要手改。** 唯一来源仍是 `schema.sql`，改完执行 `npm run db:split` 重新切；`npm run db:check` 会校验 `db/sql/` 是否已与 `schema.sql` 同步（比对指纹），过期就报错。切分器只做"按顶层分号装箱"，不做任何改写，切完会原样拼回校验，不一致直接失败——所以不存在"手写第二份 SQL 然后两边发散"。

单条语句不能再切（一条 `create function` 就是一个执行单位），目前最大的是 `begin_upload`，**3,777 字符**——这是控制台上限的硬底线。如果你的编辑器上限比它更小，只能先删函数里的注释再切。

这份脚本现在是**硬依赖**：上传、确认、下载、后台列表都只走库函数，函数缺失就 503，不再有"缺列时退回旧结构"的降级分支（理由见下节）。所以升级时务必**先在控制台跑完这个脚本，再推送代码**——顺序反了，用户会看到"服务正在升级"。

## 往返次数是这里最重要的性能指标

PostgREST 的每次调用都是一次 HTTPS 往返，而边缘函数到库隔着区域，延迟会随调用次数**线性叠加**。所以凡是"读—判—写"能在一个事务里做完的，都写成了库函数：

| 库函数 | 替代了几次往返 | 说明 |
|---|---|---|
| `begin_upload()` | 7 → **1** | 限流、内容去重（秒传）、登记文件、建分享记录 |
| `request_download()` | 3–6 → **1** | 读记录、判状态、校验提取码、两道限流、原子扣次 |
| `admin_transfers_page()` | 3 → **1** | 当页 + 总数 + 统计（SQL 里 `or` 免费，关键词不再拆两条） |
| `patch_transfer()` | 2 → **1** | 改字段 + 回读 + 推文件保留期 |
| `hit_rate_limit()` | 2 → **1** | 计数与写入同一条语句，顺手清出窗事件 |
| `transfer_shared()` + `drop_transfer()` | 4 → **2** | 单条删除；中间必须夹一次 Blob 删除，所以压不到 1 |
| `drop_transfers()` | 3N → **N+2** | 批量回收僵尸上传；对象删除合并不了，按 key 去重后以 8 并发跑 |
| `expire_transfers()` | N → **1** | 过期清理只删记录，字节交给孤儿对账 |

压不下去的只有两处，原因都在"库看不见对象存储"：上传确认要拿 `blob_key` 去 `store.list` 验对象存在（2 次），删除要先删对象再删记录（2 次）。这不是写法问题，是边界问题。

**记录与字节分开处理。** 一份字节可能被多条记录共用（秒传），所以"记录到期"不等于"字节无人使用"。`expires_at` 只管记录的死活，字节的生死只看 `files.expires_at`——它在上传、确认两处会被推到所有引用者里最晚的那个时间（秒传时把元数据推到新的 24 小时）。于是过期清理只需一条 `delete ... where expires_at <= now()`，不必为了共享去查引用；真正的回收放在 cron 的孤儿对账里，那里才需要看"还有没有人在指它"，而且是一次批量查询。

**批量删除的价值不在省往返，在省时间。** `cron` 的 `BATCH = 300`，逐条串行时 300 × 约 0.9s ≈ 270s，直接越过 `maxDuration` 的 120s——不是"删得慢"，是会被硬杀在中途，留下一批"记录还在、对象已删"的鬼记录。把对象删除按 8 并发（那一半才是耗时主体），300 条从 900 次调用降到 302 次、耗时从分钟级回到十几秒。

**为什么不给这些函数写降级分支。** 函数缺失时返回 503 并写日志，因为那只有一个原因：`schema.sql` 没重跑（正确顺序是**先跑 `schema.sql`，再发代码**；`create or replace` 是纯加成，老代码存在这些新函数也毫不知情）。多步兜底看似稳妥，实则是把同一套判定顺序写两遍：日后只改 SQL 里的阈值，兜底路径会静默沿用旧值，还会把"函数没装"这个配置错误伪装成正常服务。

**cron 同理。** 批量函数缺失时 `runFullSweep` 返回 `missing: true`，`cleanup.js` 据此回 503 而不是 `ok: true`——"今天没有过期记录"与"清理整体失效"在日志里长得一模一样，是最难自查的一类故障。

### 2. 配置环境变量

在项目设置 → 环境变量中添加：

| 变量 | 必填 | 说明 |
|---|---|---|
| `ADMIN_PASSWORD` | 是 | 管理后台密码，同时作为提取码哈希的 pepper |
| `ADMIN_TOKEN_SECRET` | 否 | 管理令牌签名密钥，缺省沿用 `ADMIN_PASSWORD` |
| `TRANSFER_API_KEYS` | 否 | 逗号分隔的 API Key。不配置也能用：不带 Key 时 MCP 匿名可用、与网页共用限流，只是无法列表与删除 |
| `BLOB_STORE_NAME` | 否 | Blob 命名空间，默认 `transfers`，首次调用自动创建 |
| `APP_BASE_URL` | 否 | 分享链接的域名前缀，例如 `https://file.example.com`。**绑定了自定义域名就建议配上**：函数的 `request.url` 是平台回源域名，不配的话分享链接可能落到内部域名上 |
| `CRON_SECRET` | 否 | 配置后定时清理接口需带 `x-cron-secret` 头 |

### 3. 发布

`edgeone.json` 已经指定 `outputDirectory: ./public` 与 `cloudFunctions.maxDuration: 120`，仓库根目录不要当输出目录用——那会把 `README.md`、`package.json`、`edgeone.json` 一起暴露出去。

```bash
npx edgeone makers deploy
```

Git 集成的项目直接推 `main` 即可，平台会自动构建；构建日志里出现 `none error in configuration file` 就说明配置通过。

### 4. 验证

访问 `/` 上传一个几 MB 的文件，拿到 `/d/<code>` 链接；打开链接下载；用 `/admin` 与 `ADMIN_PASSWORD` 登录后台。

## MCP

程序化入口只有一个：云端 MCP 端点 `POST /api/mcp`，没有本地进程。

**Key 是可选的**：不带 Key 也能用，此时上传配额与网页共用（同一 IP 同一份额度），并且只能上传与按短码查询；带上 `X-API-Key` 则不限流，并额外获得列表与删除权限——公开端点若允许遍历和删除，等于把全站文件和删除权交给任何人。

| 工具 | 作用 | 需 Key |
|---|---|---|
| `create_upload_link` | 签发预签名上传地址（15 分钟有效） | — |
| `confirm_upload` | 确认对象已落地，转为可下载 | — |
| `get_transfer` | 查询单个分享的状态与剩余次数 | — |
| `list_transfers` | 分页浏览、按状态筛选、按文件名搜索 | 是 |
| `delete_transfer` | 删除记录与对象 | 是 |

上传流程是：签发地址 → 客户端 PUT 直传 → 确认。因为文件字节不经过函数，调用方需要具备发 HTTP PUT 的能力（脚本、带终端的 AI 客户端均可）。**只会调用工具、无法执行 HTTP 的客户端不能上传文件**，这是能力边界：把文件内容塞进工具参数会撞上 6MB 请求体限制，且数 MB 的 base64 要变成模型的输出 token，实际可用性远低于理论值。客户端配置与 `curl` 脚本示例见 [`API.md`](./API.md)。

## 项目结构

```
.
├── edgeone.json                    # 函数时长、路由重写、定时清理
├── db/schema.sql                   # 建表 + 一次往返的业务函数（上传/下载/后台/统计）
├── cloud-functions/
│   ├── lib/                        # 公共模块（非路由）
│   │   ├── config.js               # 常量：25MB / 24h / 上传窗口
│   │   ├── db.js  blob.js  http.js
│   │   ├── security.js  rate.js  auth.js
│   │   ├── gc.js                   # 对象优先删除、僵尸回收、孤儿对账
│   │   ├── code.js                 # 短码分配
│   │   ├── mcp-tools.js            # MCP 工具定义与实现
│   │   └── transfer-query.js       # 后台与 API 共用的查询层
│   └── api/
│       ├── upload/{init,confirm,abort}.js
│       ├── file/[code].js          # 元信息查询
│       ├── download/[code].js      # 校验 + 原子扣次 + 流式下载
│       ├── admin/{login,files}.js  # 后台登录与文件管理
│       ├── mcp.js                  # 云端 MCP 端点（Streamable HTTP）
│       └── cron/cleanup.js         # 全量回收 + 孤儿对账
└── public/
    ├── index.html                  # 上传页
    ├── d.html                      # 下载页（/d/:code 重写到此）
    ├── admin.html                  # 管理后台
    └── assets/                     # 样式与页面脚本
```

## 设计要点

| 决策 | 原因 |
|---|---|
| 上传分两阶段 | 先写 `ready` 再传文件，一旦上传中断就会留下打不开的死链；先 `pending`、确认对象存在后再转正可以避免 |
| 次数扣减写进 SQL 函数 | "先查再改"在并发下会超发，函数内把判断与自增压进同一条 `UPDATE`，由行锁保证原子性；再与提取码校验、限流合并成一次往返，省掉 4–5 次 HTTPS 调用 |
| 删除顺序：对象优先 | 记录是对象的唯一索引。索引先消失，对象就再也查不到，只能永久占用容量 |
| 下载走函数代理 | Blob 没有公开下载地址，而代理允许在流出瞬间完成过期、提取码、次数三重校验 |
| 有效期固定 24 小时 | 少一个可配置项就少一类配置漂移，不必解释"为什么设了 7 天却三天失效" |
| 扣次先于发送 | 扣次必须发生在返回流之前（否则并发会超发）。既然只能"先扣"，就不再做退还：中断也算一次，语义统一成"发起过几次下载" |
| 提取码由服务端生成 | 用户自设必然挤在 `1234`、`aaaa`、生日这类弱值上，随机生成保证取值均匀；字符集去掉 `0 o 1 l`，避免"看对了却输入错" |
| 提取码长度固定 4 位 | 组合数靠字符集解决（32 位字符集 = 104 万种，是纯数字的 105 倍），不靠长度；再长就是让用户在手机上多敲几个字 |
| 同内容只存一份 | 链接过期后重传同一个文件是常态，存两份纯属浪费。命中要求哈希、字节数、状态、有效期全部一致；删除时按引用计数判断，还有别的记录在用就不动对象 |

回收依赖四条通道：`abort` 接口（前端取消或上传失败即时回收）、惰性清理（访问超时链接时顺手回收）、搭车清理（每次新上传并行清 3 条）、每天 cron 全量对账。前三条保证及时性，cron 用 `store.list()` 与数据库比对，负责清理失去索引的历史孤儿对象。

**cron 频率不能低于 1 天。** 免费套餐对定时任务的最短间隔限制是 86400 秒，把 `edgeone.json` 的 `cron` 改成 `0 * * * *` 会让构建在 schedule 校验处直接中止——静态文件照样发得出去，但 `routes.json` 不生成，于是**全部云函数与 rewrite 规则一起消失**，站点看起来只剩下静态页面。这个失败态很隐蔽，因为它不是 5xx，而是「页面正常、接口全返回首页」。

## 限制

- **单文件 25MB**：免费版 Blob 单值上限。升级专业版（512MB）需同步修改 `cloud-functions/lib/config.js` 的 `MAX_FILE_BYTES` 与 `public/assets/upload.js` 的 `MAX_BYTES`。
- **免费版 Blob 总容量 1GB**，超出后上传失败。
- **下载受 120 秒函数执行上限约束**：这是平台允许的最大值（`maxDuration` 可配 10–120 秒，默认 30），已顶格。下载由函数流式代理，25MB 需要约 1.7 Mbps 以上带宽。链路更慢时会中途断流，**这一次同样计入下载次数**，直接重试即可。上传不受此限——字节直传 Blob，不占函数时间。
- **提取码是 4 位字母数字**：32 个字符 × 4 位 = 104 万种，但仍属短码，安全边界在限流（每 IP + 每短码双维度）而不在强度。需要真正保密时，请把链接本身当作密钥，不要依赖提取码。
- **下载消耗函数数据传输额度**（免费版 5GB/月）。
- **定时清理精度受平台限制**，因此只作为兜底；过期链接的失效由下载时的 `expires_at` 校验保证。
- 若部署后静态页 404，在 `edgeone.json` 中补充 `"outputDirectory": "./public"`。

## 开发

```bash
npm run dev      # 本地调试
npm run deploy   # 发布
```

依赖仅在部署时安装，运行时使用 EdgeOne 内置的 `@edgeone/makers-pg` 与 `@edgeone/pages-blob`。Node.js ≥ 18（代码依赖全局 `Request` / `Headers`）。

## License

[MIT](./LICENSE)
