# API 与 MCP

中转站对外提供两组能力，共用同一套校验、限流与回收规则：**HTTP v1 API** 给脚本/服务，**MCP Server** 给 AI 客户端。

## 鉴权

在项目环境变量中配置：

| 变量 | 说明 |
|---|---|
| `TRANSFER_API_KEYS` | 逗号分隔的 Key 列表，例如 `key_a,key_b`。未配置时 v1 接口一律返回 503 |

请求时二选一传递：

```
X-API-Key: <key>
Authorization: Bearer <key>
```

Key 只做等长安全比较，不会落库；限流桶用的是它的 SHA-256 指纹前 16 位。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/uploads` | 申请上传，返回短码与预签名 `uploadUrl` |
| PUT | `<uploadUrl>` | 浏览器/脚本直传文件字节，**不经过函数** |
| POST | `/api/v1/uploads/confirm` | 确认对象已落地 → 状态转 `ready` |
| POST | `/api/v1/uploads/abort` | 放弃本次上传，立即回收对象与记录 |
| GET | `/api/v1/transfers` | 分页列出，支持 `page` / `pageSize` / `status` / `q` |
| GET | `/api/v1/transfers/:code` | 查询单个分享状态 |
| DELETE | `/api/v1/transfers/:code` | 删除分享（对象 + 记录） |

有效期**固定 24 小时**：请求里没有 ttl 字段，传了也会被忽略。链接的到期时间一律看响应里的 `expiresAt`。

### 创建上传

```bash
curl -s -X POST "$BASE/api/v1/uploads" \
  -H "x-api-key: $KEY" \
  -H "content-type: application/json" \
  -d '{"fileName":"report.pdf","contentType":"application/pdf","size":102400,"maxDownloads":3}'
```

响应：

```json
{
  "code": "K7mR2xP",
  "blobKey": "files/0f1c...",
  "uploadUrl": "https://...",
  "expiresAt": "2026-12-11T14:30:00.000Z",
  "uploadExpiresAt": "2026-12-10T14:45:00.000Z",
  "maxDownloads": 3,
  "shareUrl": "https://xxx.edgeone.site/d/K7mR2xP"
}
```

`uploadExpiresAt` 是**上传窗口**，默认 15 分钟。超过这个时间还没 confirm，记录会被判定为僵尸并回收——所以脚本要在这段时间内完成 PUT。

### 完整流程（bash）

```bash
BASE=https://xxx.edgeone.site
KEY=your-api-key
FILE=./report.pdf
SIZE=$(wc -c < "$FILE")

INIT=$(curl -s -X POST "$BASE/api/v1/uploads" \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d "{\"fileName\":\"report.pdf\",\"contentType\":\"application/pdf\",\"size\":$SIZE}")

CODE=$(echo "$INIT" | jq -r .code)
URL=$(echo "$INIT"  | jq -r .uploadUrl)

curl -s -X PUT "$URL" -H "content-type: application/pdf" --data-binary @"$FILE"

curl -s -X POST "$BASE/api/v1/uploads/confirm" \
  -H "x-api-key: $KEY" -H "content-type: application/json" \
  -d "{\"code\":\"$CODE\",\"size\":$SIZE}"
```

### 查询与删除

```bash
curl -s "$BASE/api/v1/transfers?page=1&pageSize=20&status=ready" -H "x-api-key: $KEY"
curl -s "$BASE/api/v1/transfers/K7mR2xP" -H "x-api-key: $KEY"
curl -s -X DELETE "$BASE/api/v1/transfers/K7mR2xP" -H "x-api-key: $KEY"
```

### 错误码

| 状态 | 含义 |
|---|---|
| 400 | 参数不合法（文件名、大小、次数范围） |
| 401 | 缺少 / 错误的 API Key |
| 404 | 短码不存在 |
| 409 | 对象尚未上传完成 |
| 410 | 上传窗口已过期，或链接已失效 |
| 413 | 超过 25MB |
| 429 | 触发限流（按 Key 指纹 60 次/10 分钟） |
| 503 | 未配置 `TRANSFER_API_KEYS` |

## MCP Server（云端）

MCP 端点就部署在站点自身：`POST /api/mcp`，遵循 MCP Streamable HTTP。

它是**无状态**的——不签发 `Mcp-Session-Id`，也不提供 GET 长连接。这不是省事，而是 Serverless 的硬约束：函数实例随时被回收，任何"服务端记住你是谁"的设计都会在下一个请求碎裂。

鉴权与上面的 HTTP API 共用同一把 `X-API-Key`，不另立一套，避免两条通道出现权限口径分歧。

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

不同客户端字段名略有差异（有的用 `transport: "streamable-http"`），但都只需要一个 URL 和一个鉴权头，没有本地进程、没有路径依赖。

### 工具

| 工具 | 适合谁 | 流程 |
|---|---|---|
| `create_upload_link` | 调用方**自己能发 PUT**（脚本、带终端的客户端）；大文件首选 | 签发 `uploadUrl` → PUT → `confirm_upload` |
| `confirm_upload` | 承接上一步 | 确认对象已落地，转 `ready` |
| `get_transfer` | — | 查状态、剩余次数、是否过期 |
| `list_transfers` | — | 分页浏览 |
| `delete_transfer` | — | 删除对象与记录 |

### 为什么只有一条上传通道

关键约束是：**MCP 工具只能返回文本，模型自己发不出 HTTP PUT。**

早先设计过两条路：能发 PUT 的客户端走签发 URL，只会调工具的客户端把内容直接塞进参数。后者已经删掉，因为它注定不成立：

- Cloud Functions 请求体上限 6MB，base64 膨胀约 4/3，内联原文最多约 4MB。写小会挡住能传的内容，写大必然 413。
- 更实质的问题：内联意味着内容要变成模型的输出 token。几 MB 的 base64 是数百万 token，没有模型能忠实搬完，截断与超时是常态。
- 而超过 4MB 恰恰是用户最常传的量级。一条只在小文件上成立、稍大就断的路，留着只会让调用方先试错一次。

所以只保留签发 URL：**字节永远不经过函数**。代价是要求调用方具备执行能力——纯对话界面无法上传文件，这是能力边界而非实现缺陷；它仍然可以查询、列出、删除已有分享。

### 为什么是 6MB，而不是 25MB

`create_upload_link` 只返回一个几十字节的预签名地址，函数请求体里从来没有文件字节——所以真正的天花板是 Blob 单值上限 25MB，与 Cloud Functions 的 6MB 无关。6MB 只在"把文件塞进请求体"时才成为约束，而那条路已经不存在了。

### 协议细节与验证

- `initialize` 回显客户端请求的 `protocolVersion`（支持 `2024-11-05` / `2025-03-26` / `2025-06-18`），不支持的则回最新版，交由客户端决定是否继续。
- 客户端若只接受 `Accept: text/event-stream`，响应会包成单条 SSE event；同时接受 JSON 时直接返回 `application/json`。
- 业务失败（超限、提取码非法等）放在 `result.isError` 里，让模型能读到原因自己改参数；未知工具与不认识的方法走 JSON-RPC 错误（`-32602` / `-32601`）。
- 已用官方 SDK 客户端（`StreamableHTTPClientTransport`）实测：握手协商到 `2025-06-18`，6 个工具 schema 完整，错误分支表现符合预期。

## 回收语义

三个接口与 MCP 工具都遵循同一条不变式：**对象删成功，才允许删记录**。

| 场景 | 处理 |
|---|---|
| 脚本 PUT 中途失败并调 abort | 立即删对象 + 删记录 |
| 脚本崩溃、从未调 abort | 超过上传窗口后，由惰性清理 / 上传时的搭车清理 / 每日 cron 回收 |
| cron 删对象失败 | 保留记录，下一轮重试；绝不留无索引的孤儿 |
| 历史遗留孤儿（无任何记录引用） | cron 用 `store.list()` 遍历命名空间对账删除 |

最后一行是唯一能把"记录已经没了、对象还在"的情况清掉的路径——按记录扫描永远看不见这类对象。
