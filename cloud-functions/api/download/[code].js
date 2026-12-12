import { getDb, isPermissionDenied } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig, MISSING_SECRET } from "../../lib/config.js";
import { hashCode, normalizePasscode, isPasscodeShape } from "../../lib/security.js";
import { json, fail, readJson, getIp, methodNotAllowed, serverError } from "../../lib/http.js";
import { removeTransfer } from "../../lib/gc.js";

// 提取码的两道限流：按 IP+短码挡单点爆破，按短码整体挡换 IP 的分布式尝试。
// 4 位、32 字符集 → 1,048,576 种组合；30 次/10 分钟 = 3 次/分钟，穷举需约 243 天，
// 远超过 24 小时有效期。参数放在应用侧，方便日后调整不用改库。
const PASSCODE_IP_LIMIT = 8;
const PASSCODE_CODE_LIMIT = 30;
const PASSCODE_WINDOW = 600;

// 取不到平台 IP 头时全站共用 unknown 桶（见 lib/http.js 的 getIp），配额放宽 3 倍
const UNKNOWN_IP_FACTOR = 3;

export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  return handle(ctx);
}

async function handle({ request, params, env }) {
  const cfg = getConfig(env);
  const db = getDb(env);
  const ip = getIp(request);
  const code = String(params?.code || "").trim();
  if (!code) return fail("缺少短码", 404);

  const body = await readJson(request);
  // 下载方输入的值；提取码本身由上传时服务端生成，这里只负责归一化后比对哈希
  const submitted = normalizePasscode(body.passcode);

  // 形状不对的输入不可能是正确提取码：直接给结论，一次查库都不花。
  // 提示语故意不说明长度和字符集——告诉对方"要 4 位、不含 0 o 1 l"等于把规则
  // 和已排除的字符一起交出去，而对方真正需要的只有一个结论：这个不对。
  if (submitted && !isPasscodeShape(submitted)) {
    return json({ error: "提取码错误", requiresPasscode: true }, 403);
  }
  const passcodeHash = submitted ? hashCode(submitted, cfg.tokenSecret) : null;
  // 有提取码的记录必须用 pepper 算哈希；密钥缺失时不做无 pepper 的比对，
  // 否则比对结果恒为"错误"，把配置问题伪装成"对方输错了"。
  if (submitted && !cfg.tokenSecret) return fail(MISSING_SECRET, 503);

  // 主路径：一次 RPC 完成"读记录 + 校验提取码 + 两道限流 + 原子扣次"。
  // 不做多步流程兜底：函数缺失只可能是那次 create or replace 没跑，
  // 这是配置错误，应当当场暴露，而不是悄悄退回六次往返的旧路径——
  // 那条路径和这里的 SQL 逻辑重复，改了一边必然和另一边发散。
  const result = await requestDownload(db, { code, passcodeHash, ip });
  if (!result) {
    console.error("[download] 缺少数据库函数 request_download，请执行 db/schema.sql");
    return fail("服务正在升级，请稍后再试", 503);
  }
  if (!result.ok) return denyFast(result, { db, env });
  const record = result.row;

  // 次数在这里已经原子扣掉了。扣次必须在返回流之前——否则两个并发请求会
  // 同时看到"还剩 1 次"而双双放行。代价是读流失败时这次不会退回，属于已知取舍。
  const store = getBlobStore(env);
  let stream;
  try {
    stream = await store.get(record.blob_key, { type: "stream", consistency: "strong" });
  } catch (error) {
    return serverError("download", error, "读取文件失败，请稍后重试");
  }
  if (!stream) return fail("文件已丢失，请联系管理员", 404);

  const encodedName = encodeURIComponent(record.file_name || "download");
  // 不再有事后退还，这个数字就是最终的剩余次数
  const remaining = Math.max(0, record.max_downloads - record.download_count);

  // 直接把存储流交给 Response：原来那层 ReadableStream 包装只是为了在读到
  // done / cancel 时给退款票据打信号，退款去掉后它只剩每 chunk 一次 promise 中转。
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": record.content_type || "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodedName}`,
      "cache-control": "no-store",
      // content-type 由上传方任意指定，靠 content-disposition 兜底不够：
      // 老浏览器仍可能按内容嗅探成 HTML。显式关掉嗅探。
      "x-content-type-options": "nosniff",
      "x-downloads-remaining": String(remaining),
      "access-control-expose-headers": "content-disposition, x-downloads-remaining",
    },
  });
}

/**
 * 一次往返拿到"能不能下"的结论。
 * 返回 null 表示函数不存在（create or replace 没执行），调用方应当报错而非降级。
 */
async function requestDownload(db, { code, passcodeHash, ip }) {
  const factor = ip === "unknown" ? UNKNOWN_IP_FACTOR : 1;
  const { data, error } = await db.rpc("request_download", {
    p_code: code,
    p_passcode_hash: passcodeHash,
    p_ip: ip,
    p_ip_limit: PASSCODE_IP_LIMIT * factor,
    p_code_limit: PASSCODE_CODE_LIMIT,
    p_window_seconds: PASSCODE_WINDOW,
  });

  if (error) {
    // PGRST202 是这个客户端对"schema 缓存里找不到该函数"的固定错误码。
    // 其余错误（网络中断、库不可用）照实记为 5xx，别伪装成 404 或"正在升级"。
    if (error.code === "PGRST202") return null;
    console.error(`[download] request_download 调用失败 ${error.code || ""}：${error.message}`);
    // 权限不足是配置问题（revoke 后没 grant），不是数据库故障，要说清楚
    if (isPermissionDenied(error)) return { ok: false, reason: "no_permission" };
    return { ok: false, reason: "db_error" };
  }

  // rpc 的 data 恒为数组（RETURNS json 时就是 [ {...} ]），单行取首元素
  const value = Array.isArray(data) ? data[0] : data;
  return value && typeof value === "object" ? value : null;
}

function denyFast(result, { db, env }) {
  switch (result.reason) {
    case "not_found":
      return fail("文件不存在或已删除", 404);
    case "disabled":
      return fail("该分享已被管理员停用", 410);
    case "expired":
      return fail("链接已过期", 410);
    case "exhausted":
      return fail("下载次数已用完或链接已失效", 410);
    case "need_passcode":
      return json({ error: "需要提取码", requiresPasscode: true }, 401);
    case "bad_passcode":
      return json({ error: "提取码错误", requiresPasscode: true }, 403);
    case "rate_ip":
      return fail("尝试过于频繁，请 10 分钟后再试", 429);
    case "rate_code":
      return fail("该链接的提取码尝试次数过多，请 10 分钟后再试", 429);
    case "pending":
      return handleStalePending(result, { db, env });
    case "no_permission":
      return fail("数据库权限未就绪：请按 db/sql/08.sql 末尾的说明为应用角色授权", 503);
    case "db_error":
      return fail("服务暂时不可用，请稍后再试", 500);
    default:
      return fail("暂时无法下载，请稍后再试", 409);
  }
}

// 有人打开了超时未完成的链接 → 顺手回收这条僵尸上传。
// 下载页是最自然的清理触发点：它证明这条记录确实被人看到过。
async function handleStalePending(result, { db, env }) {
  const cfg = getConfig(env);
  const age = Date.now() - new Date(result.created_at).getTime();
  if (Number.isFinite(age) && age > cfg.pendingTtlSeconds * 1000) {
    await removeTransfer(db, getBlobStore(env), { id: result.id, blob_key: result.blob_key });
    return fail("上传未完成，链接已失效", 410);
  }
  return fail("文件正在准备中，请稍后再试", 409);
}
