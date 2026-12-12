import { getDb } from "./db.js";
import { getBlobStore } from "./blob.js";
import { findTransfer, findTransferPublic, listTransfers, toPublicRow } from "./transfer-query.js";
import { removeTransfer } from "./gc.js";
// 复用网页上传那套校验与签发逻辑：MCP 不该有第二套"文件多大算超限"的判断
import { handle as createUploadIntent } from "../api/upload/init.js";
import { handle as confirmUploadIntent } from "../api/upload/confirm.js";

// 传文件只有一条路：签发 URL + 本地直传。
// 曾经保留过"内容直接塞进工具参数"的兜底，但那条路注定受 Cloud Functions
// 6MB 请求体天花板约束——把上限写小会挡住能传的内容，写大会必然 413，
// 而且大段 base64 要变成模型的输出 token，本来就不可靠。既然两条路都不划算，
// 就只留一条：字节永远不经过函数。

export const TOOLS = [
  {
    name: "create_upload_link",
    description:
      "签发一个预签名上传地址（15 分钟内有效），适用于调用方自己能发 HTTP PUT 的场景——大文件请优先用这条。contentHash（文件 sha256）必传：云端已有相同内容时会跳过整个上传，返回 deduped=true 且 uploadUrl 为 null。流程：调用本工具拿 uploadUrl → 用 PUT 上传文件字节（Content-Type 必须与返回的 contentType 一致）→ 调 confirm_upload 完成。单文件上限 25MB。",
    inputSchema: {
      type: "object",
      properties: {
        fileName: { type: "string", description: "下载时显示的文件名，建议带扩展名" },
        size: { type: "integer", minimum: 1, description: "文件字节数，用于服务端预校验" },
        contentHash: {
          type: "string",
          pattern: "^[a-f0-9]{64}$",
          description:
            "文件内容的 sha256（64 位小写十六进制），必传。库里已有同一份内容时会整个跳过上传（秒传）：返回 deduped=true 且 uploadUrl 为 null，此时不必再 PUT，直接使用返回的 shareUrl。计算方式：sha256sum <文件> / shasum -a 256 <文件> / openssl dgst -sha256 <文件>",
        },
        contentType: {
          type: "string",
          description: "MIME 类型；必须与后续 PUT 的 Content-Type 完全一致，否则 403",
        },
        maxDownloads: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "可下载次数上限，默认 2，最多 10",
        },
        passcode: {
          type: "boolean",
          description:
            "是否需要提取码：true 时由服务端生成 4 位小写字母/数字（不含 0 o 1 l，避免看错），随返回值的 passcode 字段给出（仅此一次，不落库明文）",
        },
      },
      required: ["fileName", "size", "contentHash"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "confirm_upload",
    description:
      "PUT 上传完成后调用：确认 Blob 里确实存在该对象，状态转为可下载并返回分享链接。若超过 15 分钟上传窗口则会失败，需要重新签发。",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "create_upload_link 返回的短码" },
        size: { type: "integer", minimum: 1, description: "实际上传的字节数" },
      },
      required: ["code", "size"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_transfer",
    description: "查询某个短码对应文件的状态：剩余下载次数、是否过期、是否就绪。",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: "分享短码" } },
      required: ["code"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_transfers",
    description: "分页列出全部分享，可按状态筛选或按文件名/短码搜索。",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1, description: "页码，默认 1" },
        pageSize: { type: "integer", minimum: 1, maximum: 50, description: "每页条数，默认 20" },
        status: {
          type: "string",
          enum: ["ready", "unusable", "pending", "disabled", "deleted"],
          description:
            "筛选。ready=此刻可下载（就绪且未过期且次数未用完），unusable=其余全部（两者互补，合起来即全部）；pending/disabled/deleted 按列值匹配，是原始状态",
        },
        q: { type: "string", description: "按文件名模糊搜索，或精确匹配短码" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "delete_transfer",
    description: "删除一个分享的记录与对象本体，操作不可恢复。",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: "分享短码" } },
      required: ["code"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
];

// 免鉴权（无 API Key）只允许"产生内容"和"读一个自己已经知道的短码"。
// 列表与删除必须持 Key：否则公开端点等于把全部文件和删除权交给任何人。
const ADMIN_ONLY = new Set(["list_transfers", "delete_transfer"]);

export function toolsFor(keyed) {
  return keyed ? TOOLS : TOOLS.filter((tool) => !ADMIN_ONLY.has(tool.name));
}

export async function callTool(name, args = {}, ctx = {}) {
  if (!ctx.keyed && ADMIN_ONLY.has(name)) {
    throw new Error(
      `工具 ${name} 需要 API Key：请在请求头带上 X-API-Key。免鉴权调用只允许上传与按短码查询。`,
    );
  }
  if (name === "create_upload_link") return createUploadLink(args, ctx);
  if (name === "confirm_upload") return confirmUploadTool(args, ctx);
  if (name === "get_transfer") return getTransfer(args, ctx);
  if (name === "list_transfers") return listTransfersTool(args, ctx);
  if (name === "delete_transfer") return deleteTransfer(args, ctx);
  const error = new Error(`未知工具：${name}`);
  error.unknownTool = true;
  throw error;
}

/**
 * 把工具参数包成一个合成的 Request，转交给网页上传的 handle()。
 *
 * 看起来绕，但这比复制一份校验逻辑可靠得多：25MB 判定、次数范围、提取码长度、
 * 限流窗口、短码分配、僵尸回收，全部只有一处实现。两条入口一旦各自演化，
 * "MCP 能传 30MB 而网页不能"这类口径分裂是迟早的事。
 */
function synthesizeRequest(original, body) {
  const headers = new Headers(original.headers);
  headers.set("content-type", "application/json");
  return new Request(original.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function createUploadLink(args, ctx) {
  const { env, request } = ctx;
  const fileName = String(args.fileName || "").trim();
  if (!fileName) throw new Error("缺少 fileName");

  const size = Number(args.size);
  if (!Number.isFinite(size) || size <= 0) throw new Error("size 必须为文件字节数（正整数）");

  // 在这里就挡掉空哈希，别等 init 回 400：MCP 的错误信息只有调用方看得到，
  // 越早说清"缺什么、怎么算"越省事。
  const contentHash = String(args.contentHash || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(contentHash)) {
    throw new Error(
      "contentHash 必须是文件内容的 sha256（64 位小写十六进制）。可用 sha256sum / shasum -a 256 / openssl dgst -sha256 计算",
    );
  }

  const synthetic = synthesizeRequest(request, {
    fileName,
    contentType: args.contentType || "application/octet-stream",
    size,
    contentHash,
    passcode: args.passcode === true,
    maxDownloads: args.maxDownloads ?? 2,
  });

  // 带 Key = 可信自动化，跳过限流；匿名则一个参数都不传，
  // 让 handle() 落回默认桶 upload:<ip>——与网页共用同一份额度，不另开小灶。
  const response = await createUploadIntent(
    { request: synthetic, env },
    ctx.keyed ? { skipRateLimit: true } : {},
  );

  const data = await response.json();
  if (!response.ok) throw new Error(data?.error || `签发失败（HTTP ${response.status}）`);

  return {
    ...data,
    instructions:
      "用 PUT 把文件字节上传到 uploadUrl（Content-Type 必须与上面 contentType 完全一致，否则 403）；上传成功后调用 confirm_upload，传入 code 与 size。uploadExpiresAt 之后地址失效，需重新签发。",
  };
}

async function confirmUploadTool(args, ctx) {
  const { env, request } = ctx;
  const code = String(args.code || "").trim();
  if (!code) throw new Error("缺少 code");

  const size = Number(args.size);
  if (!Number.isFinite(size) || size <= 0) throw new Error("size 必须为文件字节数（正整数）");

  const synthetic = synthesizeRequest(request, { code, size });
  // 确认只认短码：网页端与 MCP 走同一套逻辑，不再比来源 IP（详见 confirm.js 说明）。
  const response = await confirmUploadIntent({ request: synthetic, env });

  const data = await response.json();
  if (!response.ok) throw new Error(data?.error || `确认失败（HTTP ${response.status}）`);
  return data;
}

async function getTransfer(args, { env }) {
  const code = String(args.code || "").trim();
  if (!code) throw new Error("缺少 code");
  // 匿名也能调这个工具：只取公开字段，别把 uploader_ip / note / blob_key 带出去
  const row = await findTransferPublic(getDb(env), code);
  if (!row) throw new Error(`找不到短码 ${code}`);
  return toPublicRow(row);
}

async function listTransfersTool(args, { env }) {
  const page = Math.max(1, Number(args.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(args.pageSize) || 20));
  const status = typeof args.status === "string" ? args.status : "";
  const q = typeof args.q === "string" ? args.q : "";
  return listTransfers(getDb(env), { page, pageSize, status, q });
}

async function deleteTransfer(args, { env }) {
  const code = String(args.code || "").trim();
  if (!code) throw new Error("缺少 code");

  const db = getDb(env);
  const row = await findTransfer(db, code);
  if (!row) throw new Error(`找不到短码 ${code}`);

  const result = await removeTransfer(db, getBlobStore(env), row);
  if (!result.removed) throw new Error(`删除失败：${result.reason}`);
  return { ok: true, code };
}
