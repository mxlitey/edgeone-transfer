# MCP 与接口说明

程序化访问只有一条带鉴权的入口：部署在站点自身的**云端 MCP**（`POST /api/mcp`）。网页用的上传、下载接口是公开的，属于内部实现，不承诺跨版本兼容。

## 鉴权

| 变量 | 说明 |
|---|---|
| `TRANSFER_API_KEYS` | 逗号分隔的 Key 列表，例如 `key_a,key_b`。未配置时 `/api/mcp` 一律返回 503 |

请求时二选一传递：

```
X-API-Key: <key>
Authorization: Bearer <key>
```

Key 只做等长安全比较，不落库、不写日志；限流桶用它的 SHA-256 指纹前 16 位。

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

| 工具 | 参数 | 行为 |
|---|---|---|
| `create_upload_link` | `fileName`、`size`（必填）、`contentType`、`maxDownloads`、`passcode` | 校验元数据并签发预签名 `uploadUrl`，15 分钟有效 |
| `confirm_upload` | `code`、`size` | 确认 Blob 中确实存在该对象，状态转 `ready`，返回 `shareUrl` |
| `get_transfer` | `code` | 查询剩余次数、到期时间、是否就绪 |
| `list_transfers` | `page`、`pageSize`、`status`、`q` | 分页浏览，可按状态筛选或按文件名/短码搜索 |
| `delete_transfer` | `code` | 删除对象与记录，不可恢复 |

### 上传流程

1. `create_upload_link` → 拿到 `uploadUrl` 与 `code`
2. 调用方向 `uploadUrl` 发 **PUT**，`Content-Type` 必须与签发时传入的完全一致，否则 403
3. `confirm_upload(code, size)` → 返回 `shareUrl`

文件字节从调用方直入 Blob，**从不经过函数**。因此上限是 Blob 单值 25MB，与 Cloud Functions 的 6MB 请求体限制无关。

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

INIT=$(curl -s -X POST "$BASE/api/upload/init" \
  -H "content-type: application/json" \
  -d "{\"fileName\":\"report.pdf\",\"contentType\":\"application/pdf\",\"size\":$SIZE}")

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
  "shareUrl": "https://xxx.edgeone.site/d/K7mR2xP"
}
```

有效期固定 24 小时：请求里没有 ttl 字段，传了也会被忽略。到期时间一律看 `expiresAt`。

**脚本使用须知：**

- 上传限流为 **10 次 / 10 分钟 / IP**，确认时必须与申请时同一出口 IP，否则 403。跨机器、跨网络的自动化请改用 MCP（`confirm` 在 MCP 路径下跳过 IP 校验，因为服务端出口 IP 可能漂移）。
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
| GET/PATCH/DELETE | `/api/admin/files`、`/api/admin/files/:id` | 后台列表与文件管理 |
| POST | `/api/cron/cleanup` | 定时回收，可配 `CRON_SECRET` 保护 |
| POST | `/api/mcp` | 云端 MCP 端点 |

下载由函数流式代理，耗时取决于客户端带宽：25MB 在 120 秒的执行上限内，需要约 1.7 Mbps 以上。

## 回收语义

所有删除路径遵循同一条不变式：**对象删成功，才允许删记录**。

| 场景 | 处理 |
|---|---|
| 客户端 PUT 失败并调 abort | 立即删对象 + 删记录 |
| 客户端崩溃、从未调 abort | 超过上传窗口后，由惰性清理 / 上传时的搭车清理 / 每日 cron 回收 |
| cron 删对象失败 | 保留记录，下一轮重试；绝不留无索引的孤儿 |
| 历史遗留孤儿（无任何记录引用） | cron 用 `store.list()` 遍历命名空间对账删除 |

最后一行是唯一能清掉"记录已没了、对象还在"的路径——按记录扫描永远看不见这类对象。
