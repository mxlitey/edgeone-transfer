import { resolveAuth } from "../lib/auth.js";
import { toolsFor, callTool } from "../lib/mcp-tools.js";
import { json, methodNotAllowed } from "../lib/http.js";

/**
 * 云端 MCP 端点（MCP Streamable HTTP）
 *
 * 无状态实现：每个 POST 独立处理，不签发 Mcp-Session-Id，也不提供 GET 长连接。
 * 这正好贴合 Serverless——函数实例随时回收，任何"服务端记住你"的设计都会碎。
 *
 * 鉴权是可选的：不带 Key 也能用，此时上传配额与网页共用（同一 IP 同一份额度）；
 * 带合法 Key 则视为可信自动化，跳过限流，并额外获得列表与删除权限。
 */
const SUPPORTED_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const LATEST_VERSION = "2025-06-18";
const SERVER_INFO = { name: "edgeone-transfer", version: "1.0.0" };
const INSTRUCTIONS =
  "临时文件中转服务。上传流程：先算文件的 sha256（sha256sum / shasum -a 256 / openssl dgst -sha256），调 create_upload_link 时作为 contentHash 一并传入 → 拿预签名地址 → 用 PUT 上传文件字节（Content-Type 必须与返回的一致）→ 调 confirm_upload 完成。contentHash 必传：云端已有相同内容时返回 deduped=true 且 uploadUrl 为 null，此时无需上传，直接用 shareUrl。单文件上限 25MB，有效期固定 24 小时，分享链接形如 <站点>/d/<code>。提取码由服务端生成 4 位小写字母或数字，可在 create_upload_link 传 passcode: true 开启，明文只在返回值里出现一次。未携带 API Key 时，上传配额与网页共用（每 IP 10 次 / 10 分钟），且不提供列表与删除工具；携带 X-API-Key 后不再限流并可用全部工具。删除不可恢复。文件字节不经过本接口，调用方需具备发 HTTP 请求的能力。";

export async function onRequest({ request, env }) {
  // 无状态模式没有服务端推送流，也没有会话可删
  if (request.method === "GET" || request.method === "DELETE") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  if (request.method !== "POST") return methodNotAllowed(["POST"]);

  const auth = resolveAuth(request, env);
  if (!auth.ok) {
    return respond(rpcError(null, -32001, auth.error), request, auth.status);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return respond(rpcError(null, -32700, "Parse error"), request);
  }

  const messages = Array.isArray(payload) ? payload : [payload];
  if (messages.length === 0) {
    return respond(rpcError(null, -32600, "Empty batch"), request);
  }

  const ctx = { env, request, keyed: auth.keyed };
  const results = [];
  for (const message of messages) {
    const result = await dispatch(message, ctx);
    if (result) results.push(result);
  }

  // 全是通知（client 的 initialized 回执）时按规范返回 202 空体
  if (results.length === 0) return new Response(null, { status: 202 });

  return respond(Array.isArray(payload) ? results : results[0], request);
}

async function dispatch(message, ctx) {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return rpcError(null, -32600, "Invalid Request");
  }

  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }

    case "notifications/initialized":
    case "notifications/cancelled":
    case "notifications/roots/list_changed":
      return null;

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      // 匿名只看到上传与查询：把"做不到"的功能从清单里摘掉，
      // 比让模型调一次再收到"需要 Key"更省一次往返，也不会误导它去试
      return rpcResult(id, { tools: toolsFor(ctx.keyed) });

    case "tools/call": {
      const name = params?.name;
      if (typeof name !== "string" || !name.trim()) {
        return rpcError(id, -32602, "缺少工具名");
      }
      try {
        const result = await callTool(name, params?.arguments || {}, ctx);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (error) {
        // 未知工具是协议层错误；业务失败按规范放进 result.isError，
        // 让模型能读到原因（超限、提取码非法……）并自己改参数重试
        if (error?.unknownTool) return rpcError(id, -32602, error.message);
        return rpcResult(id, {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        });
      }
    }

    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `不支持的方法：${method}`);
  }
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function respond(body, request, status = 200) {
  // 客户端若只接受 SSE（Accept: text/event-stream），把单条消息包成一个 event 发出去。
  // 规范允许无状态服务端直接用 application/json 响应，两种都兼容更省事。
  const accept = request.headers.get("accept") || "";
  const wantsSse =
    accept.includes("text/event-stream") && !accept.includes("application/json");

  if (wantsSse) {
    return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
      status,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
      },
    });
  }

  return json(body, status);
}
