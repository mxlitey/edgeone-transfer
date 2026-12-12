# MCP 与接口说明

程序化访问只有一条带鉴权的入口：部署在站点自身的**云端 MCP**（`POST /api/mcp`）。网页用的上传、下载接口是公开的，属于内部实现，不承诺跨版本兼容。

## 鉴权（可选）

带 Key 是"提权"，不是"准入"——不带 Key 也能用，只是配额和工具范围不同：

| 调用方式 | 上传配额 | 可用工具 |
|---|---|---|
| 不带 Key（匿名） | 与网页共用同一份额度：10 次 / 10 分钟 / IP | `create_upload_link`、`confirm_upload`、`get_transfer` |
| 带合法 Key | 不限流 | 全部 5 个，含 `list_transfers` 与 `delete_transfer` |

| 变量 | 说明 |
|---|---|
| `TRANSFER_API_KEYS` | 逗号分隔的 Key 列表，例如 `key_a,key_b`。**不配置也能用**，只是没有 Key 可以发 |

请求时二选一传递：

```
X-API-Key: <key>
Authorization: Bearer <key>
```

Key 只做等长安全比较，不落库、不写日志。

三种边界情况都按"不将就"处理：

- **带了错 Key → 401**，绝不静默降级成匿名。否则调用方会以为自己有配额豁免，实际在按 IP 排队，出问题时毫无线索。
- **服务端没配 Key 却收到 Key → 401**，并说明原因，避免误以为"服务端没开就该放行"。
- **匿名不能列表与删除**。公开端点若允许遍历或删除，等于把全站文件清单和删除权交给任何人。匿名时这两个工具不会出现在 `tools/list` 里，直接调用同样被拒。


## MCP Server（云端）

MCP 端点就部署在站点自身：`POST /api/mcp`，遵循 MCP Streamable HTTP。

它是**无状态**的——不签发 `Mcp-Session-Id`，也不提供 GET 长连接。这不是省事，而是 Serverless 的硬约束：函数实例随时被回收，任何"服务端记住你是谁"的设计都会在下一个请求碎裂。

### 客户端配置

```json
{
  "mcpServers": {
    "edgeone-transfer": {
      "type": "http",
      "url": "https://xxx.edgeone.site/api/mcp",
      "headers": { "X-API-Key": "your-api-key" }
    }
  }
}
```

不同客户端字段名略有差异（有的写 `transport: "streamable-http"`），但都只需要一个 URL 和一个鉴权头，没有本地进程、没有路径依赖。

### 工具

| 工具 | 参数 | 权限 | 行为 |
|---|---|---|---|
| `create_upload_link` | `fileName`、`size`、`contentHash`（均必填）、`contentType`、`maxDownloads`、`passcode` | 匿名可用 | 校验元数据并签发预签名 `uploadUrl`，15 分钟有效；命中相同内容则不必上传 |
| `confirm_upload` | `code`、`size` | 匿名可用 | 确认 Blob 中确实存在该对象，状态转 `ready`，返回 `shareUrl` |
| `get_transfer` | `code` | 匿名可用 | 查询剩余次数、到期时间、是否就绪 |
| `list_transfers` | `page`、`pageSize`、`status`、`q` | **需 Key** | 分页浏览，可按状态筛选或按文件名/短码搜索 |
| `delete_transfer` | `code` | **需 Key** | 删除对象与记录，不可恢复 |

### 上传流程

1. 先算 sha256：`sha256sum "$FILE"` / `shasum -a 256 "$FILE"` / `openssl dgst -sha256 "$FILE"`
2. `create_upload_link(fileName, size, contentHash)` → 拿到 `uploadUrl` 与 `code`
3. 调用方向 `uploadUrl` 发 **PUT**，`Content-Type` 必须与签发时传入的完全一致，否则 403
4. `confirm_upload(code, size)` → 返回 `shareUrl`

`contentHash` 必传：它决定这次上传能不能命中已有内容。命中时 `uploadUrl` 为 `null`、`deduped` 为 `true`，第 3、4 步都跳过。

文件字节从调用方直入 Blob，**从不经过函数**。因此上限是 Blob 单值 25MB，与 Cloud Functions 的 6MB 请求体限制无关。

### 提取码

提取码**由服务端生成，固定 4 位小写字母或数字**，不接受自定义值：`create_upload_link` 传 `passcode: true` 即可；**不传这个字段按"需要提取码"处理**，想要公开链接必须显式传 `passcode: false`。明文出现在 `init` 响应的 `passcode` 字段，同时库里另存一份明文（`passcode_plain`）供管理员在后台回看——校验始终走 `sha256(pepper + code)`，明文只在管理端列表接口里出现，MCP 与 v1 API 不返回。

字符集是 32 个字符：`23456789abcdefghijkmnpqrstuvwxyz`，去掉了 `0`、`o`、`1`、`l` 四个最容易看错的字符。比对前输入会统一转小写，所以对方开着 CapsLock 输入也不会失败。

为什么不让用户自设：自设必然集中在 `1234`、`aaaa`、生日这类弱值，实际熵远低于理论熵；交给服务端随机至少保证取值均匀。

32 个字符 × 4 位 = `1,048,576` 种组合，是纯数字（1 万）的 105 倍。但 4 位的**安全边界依然在限流，不在强度**：下载接口按 IP + 短码限 8 次 / 10 分钟，按短码整体限 30 次 / 10 分钟。后者意味着穷举全部组合需约 243 天，远超 24 小时有效期。所以它是"配合链接用的门锁"，不是密码。

另外，长度或字符集都对不上的输入会在比对哈希**之前**就被拒（403），既不消耗对方的尝试额度，也不会因为一个打错的字把人锁在门外。提示语统一是「提取码错误」——不告诉对方要几位、不含哪些字符，只给结论。


### 为什么只有签发 URL 一条路

MCP 工具只能返回文本，模型自己发不出 HTTP PUT。曾经保留过"把内容塞进工具参数"的兜底通道，已移除，因为它注定不成立：

- Cloud Functions 请求体上限 6MB，base64 膨胀约 4/3，内联原文最多约 4MB。写小挡内容，写大必 413。
- 更实质的是：内联意味着内容要变成**模型的输出 token**。几 MB 的 base64 是数百万 token，没有模型能忠实搬完，截断与超时是常态。
- 而超过 4MB 恰恰是最常传的量级。一条只在小文件上成立的路，留着只会让调用方先试错一次。

代价是要求调用方具备执行能力。纯对话界面不能上传文件，这是能力边界而非实现缺陷；它仍然可以查询、列出、删除已有分享。

### 协议细节与验证

- `initialize` 回显客户端请求的 `protocolVersion`（支持 `2024-11-05` / `2025-03-26` / `2025-06-18`），不支持的则回最新版，交由客户端决定是否继续。
- 客户端若只接受 `Accept: text/event-stream`，响应会包成单条 SSE event；同时接受 JSON 时直接返回 `application/json`。
- 业务失败（超限、参数非法等）放在 `result.isError` 里，让模型能读到原因自行改参数；未知工具与不认识的方法走 JSON-RPC 错误（`-32602` / `-32601`）。
- 已用官方 SDK 客户端（`StreamableHTTPClientTransport`）实测：握手协商到 `2025-06-18`，5 个工具 schema 完整，错误分支表现符合预期。

## 用脚本上传（curl）

没有独立的 REST 版本：直接调用网页使用的公开接口，三步完成。

```bash
BASE=https://xxx.edgeone.site
FILE=./report.pdf
SIZE=$(wc -c < "$FILE")
HASH=$(sha256sum "$FILE" | cut -d' ' -f1)

INIT=$(curl -s -X POST "$BASE/api/upload/init" \
  -H "content-type: application/json" \
  -d "{\"fileName\":\"report.pdf\",\"contentType\":\"application/pdf\",\"size\":$SIZE,\"contentHash\":\"$HASH\"}")

CODE=$(echo "$INIT" | jq -r .code)
URL=$(echo "$INIT"  | jq -r .uploadUrl)

curl -s -X PUT "$URL" -H "content-type: application/pdf" --data-binary @"$FILE"

curl -s -X POST "$BASE/api/upload/confirm" \
  -H "content-type: application/json" \
  -d "{\"code\":\"$CODE\",\"size\":$SIZE}"
```

`init` 的响应：

```json
{
  "code": "K7mR2xP",
  "blobKey": "files/0f1c...",
  "uploadUrl": "https://...",
  "expiresAt": "2026-12-11T14:30:00.000Z",
  "uploadExpiresAt": "2026-12-10T14:45:00.000Z",
  "maxDownloads": 2,
  "passcode": "4821",
  "shareUrl": "https://xxx.edgeone.site/d/K7mR2xP"
}
```

`passcode` 仅在请求了提取码时非 `null`，且只在这里出现一次。有效期固定 24 小时：请求里没有 ttl 字段，传了也会被忽略。到期时间一律看 `expiresAt`。

### 内容去重（秒传）

`init` 必须带一个 `contentHash`（文件内容的 sha256，64 位小写十六进制）。命中已有对象时响应里是 `"deduped": true`、`"uploadUrl": null`，**此时不要再发 PUT，也不需要 confirm**——记录已经是 `ready`，`shareUrl` 直接可用：

```json
{ "code": "K7mR2xP", "deduped": true, "uploadUrl": null, "shareUrl": "https://.../d/K7mR2xP" }
```

命中条件同时要求：哈希相同、字节数相同、那行文件记录未过保留期，**且这份字节确实已经落地**（同内容的另一条上传若还在 PUT 中途，不会被当成命中——否则返回的 `shareUrl` 打开就是 404）。文件信息存在独立的 `files` 表里（`blob_key`、`content_hash`、`content_type`、`size_bytes`、`created_at`、`expires_at`），`transfers` 通过 `file_id` 引用它——**存储里只保留一份字节，元信息也只有一份**。每条分享记录仍各自持有短码、提取码、下载次数和过期时间；删掉其中一条不影响其它记录，只有当最后一条引用消失时才真正删除对象与文件行。

缺失或格式不合法（不是 64 位小写十六进制）一律 **400**，不降级成普通上传——没有哈希就查不了重，秒传能不能发生会变成"调用方有没有实现哈希"，而不是"这份内容是否已在库里"。

**脚本使用须知：**

- 上传限流为 **10 次 / 10 分钟 / IP**（与网页、匿名 MCP 调用共用同一份额度），确认时必须与申请时同一出口 IP，否则 403。跨机器、跨网络的自动化请改用 MCP：持 Key 时既跳过限流，也跳过 IP 校验（服务端出口 IP 可能漂移）。
- 公开接口**不读 `X-API-Key`**：想绕开限流只能用 MCP，不是在这里加个头就能生效。
- 必须在 `uploadExpiresAt` 之前完成 PUT，否则地址失效；超过上传窗口 20 分钟仍未确认的记录，会被判定为僵尸并回收。
- 这些是内部接口，参数与路径可能随版本调整。需要稳定契约时，请依赖 MCP 工具而非这些 URL。

## 接口清单（内部）

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/upload/init` | 校验 + 限流 + 签发上传地址 |
| PUT | `<uploadUrl>` | 直传文件字节（指向 Blob，不经过函数） |
| POST | `/api/upload/confirm` | 确认对象存在 → `ready` |
| POST | `/api/upload/abort` | 主动中止，立即回收 |
| GET | `/api/file/:code` | 查询元信息（不扣次数、不需提取码） |
| POST | `/api/download/:code` | 校验提取码 + 原子扣次 + 流式下载 |
| POST | `/api/admin/login` | 管理密码换令牌（12 小时） |
| GET/PATCH/DELETE | `/api/admin/files`、`/api/admin/files/:id` | 后台列表与文件管理；列表额外返回提取码明文 `passcode`（仅管理端）。`PATCH` 只接受 `maxDownloads`、`note`（过期时间不可改，保留期由上传时定死），没有停用状态——删除才是唯一的下线方式 |
| POST | `/api/cron/cleanup` | 定时回收。仅 POST；有库内闸门（一小时最多一次），未过闸回 200 `{skipped}` |
| POST | `/api/mcp` | 云端 MCP 端点 |

下载由函数流式代理，耗时取决于客户端带宽：25MB 在 120 秒的执行上限内，需要约 1.7 Mbps 以上。

## 下载计次

扣次在返回字节流**之前**完成（`request_download` 内部原子自增），因为并发下"先查再改"必然超发。代价是：字节没送完，这次也算用掉了——中断不退还，`download_count` 记的是"发起过几次下载"。

`request_download(p_code, p_passcode_hash, p_ip, ...)` 是下载的唯一路径：读记录、判状态、校验提取码、两道限流、扣次全在库内一次完成，接口只发一次 HTTPS 请求。提取码形状不对的输入在函数外就被拒了，连这次请求都不花。函数缺失（`PGRST202`）时返回 **503**——那是 `schema.sql` 没重跑，属于配置错误，不做降级。

扣次成功之后才去取对象流：`store.get` 抛错回 500，对象为空回 404「文件已丢失」，两种情况都不退次数。存储流的 `Response` body 直接透传，没有中间层——只有在需要判断"读没读完"时才需要那层包装，而它唯一的目的就是驱动退票。

`x-downloads-remaining` 是扣减后的最终剩余次数，不会再变。响应里还有 `x-content-type-options: nosniff`：`content-type` 由上传方指定，靠 `content-disposition` 兜底不够，得显式关掉嗅探。

这条逻辑依赖 `db/schema.sql` 里的 `request_download` 等函数，升级时记得**先重跑该脚本、再发代码**。控制台 SQL 编辑器有长度上限，`db/sql/01..08.sql` 是同一份脚本按语句边界切好的分段，按序号执行即可（改 `schema.sql` 后跑 `npm run db:split` 重新生成）。

## 往返次数

所有读写都收敛到 `db/schema.sql` 里的库函数，接口侧只发一次 PostgREST 请求（除两处必须夹 Blob 操作的地方）：

| 接口 | 往返 | 库函数 |
|---|---|---|
| `POST /api/upload/init` | 1 | `begin_upload()`：限流 + 指纹去重 + 登记文件 + 建记录 |
| `POST /api/upload/confirm` | 2 | `confirm_upload()`：读记录取 `blob_key`（库看不见对象存储，必需）→ 转正 |
| `POST /api/download/:code` | 1 | `request_download()` |
| `GET /api/file/:code` | 1 | 单条 `select` |
| `GET /api/admin/files` | 1 | `admin_transfers_page()`：当页 + 总数 + 统计 |
| `PATCH /api/admin/files/:id` | 1 | `patch_transfer()`：改字段 + 回读 |
| `DELETE /api/admin/files/:id` | 3 | 读记录 → `transfer_shared()` → 删对象 → `drop_transfer()` |
| `POST /api/upload/abort` | 3 | 同上 |
| `POST /api/admin/login` | 1 | `hit_rate_limit()` |

函数缺失（`PGRST202`）一律返回 **503**，不做降级：那只有一个原因——`schema.sql` 没重跑。

## 回收语义

所有删除路径遵循同一条不变式：**对象删成功，才允许删记录**。

| 场景 | 处理 |
|---|---|
| 客户端 PUT 失败并调 abort | 立即删对象 + 删记录 |
| 客户端崩溃、从未调 abort | 超过上传窗口后，由惰性清理 / 上传时的搭车清理 / 每日 cron 回收 |
| cron 删对象失败 | 保留记录，下一轮重试；绝不留无索引的孤儿 |
| 历史遗留孤儿（无任何记录引用） | cron 用 `store.list()` 遍历命名空间对账删除 |

最后一行是唯一能清掉"记录已没了、对象还在"的路径——按记录扫描永远看不见这类对象。
