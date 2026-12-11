import { randomUUID } from "node:crypto";
import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { hashCode, randomPasscode } from "../../lib/security.js";
import { allocateCode } from "../../lib/code.js";
import { json, fail, readJson, getIp, methodNotAllowed, originOf } from "../../lib/http.js";
import { hitRateLimit } from "../../lib/rate.js";
import { sweepPending } from "../../lib/gc.js";

// 每次上传顺带回收几条僵尸上传：不依赖 cron 频率，也不额外占用一次函数调用
const PIGGYBACK_SWEEP = 3;

export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  return handle(ctx);
}

export async function handle({ request, env, waitUntil }, options = {}) {
  const cfg = getConfig(env);
  const db = getDb(env);
  const ip = getIp(request);
  const body = await readJson(request);

  const fileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
  const contentType =
    typeof body.contentType === "string" && body.contentType.trim()
      ? body.contentType.trim().slice(0, 200)
      : "application/octet-stream";
  const size = Number(body.size);
  // 提取码只接受"要不要"这个开关，具体值由服务端生成 4 位小写字母/数字。
  // 统一成固定长度后，校验逻辑只剩一条，也不会出现"自设 32 位、对方输错"的沟通成本。
  if (body.passcode != null && typeof body.passcode !== "boolean") {
    return fail("passcode 只接受布尔值：提取码由服务端生成 4 位小写字母或数字，不接受自定义值");
  }
  // 不传这个字段就按"需要提取码"处理：默认更安全，想要公开链接得显式说不。
  const needsPasscode = body.passcode !== false;
  const maxDownloads = body.maxDownloads == null ? 2 : Number(body.maxDownloads);

  if (!fileName || fileName.length > 255) return fail("文件名无效");
  if (!Number.isFinite(size) || size <= 0) return fail("文件大小无效");
  if (size > cfg.maxFileBytes) return fail("文件超过 25MB 上限", 413);
  if (!Number.isInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 10) {
    return fail("下载次数需为 1-10 的整数");
  }

  // 默认桶必须与网页完全一致（upload:<ip>），这样 MCP 匿名调用不会绕开网页配额，
  // 也不会另起一个桶导致"网页被限了、MCP 还能传"的口径分裂。
  const windowSeconds = options.windowSeconds ?? 600;
  let limit = { allowed: true };
  if (!options.skipRateLimit) {
    const bucket = options.bucket || `upload:${ip}`;
    const limitCount = options.limit ?? 10;
    limit = await hitRateLimit(db, bucket, limitCount, windowSeconds);
  }
  if (!limit.allowed) {
    return json({ error: "上传过于频繁，请稍后再试" }, 429, {
      "retry-after": String(limit.retryAfter || windowSeconds),
    });
  }

  const store = getBlobStore(env);

  // 短码分配与僵尸回收并行，避免回收动作拖慢上传响应
  const sweepTask = sweepPending(db, store, cfg.pendingTtlSeconds, PIGGYBACK_SWEEP).catch(
    () => null,
  );
  const code = await allocateCode(db);

  const blobKey = `files/${randomUUID()}`;
  const expiresAt = new Date(Date.now() + cfg.ttlSeconds * 1000).toISOString();
  const uploadExpiresAt = new Date(Date.now() + cfg.uploadUrlTtlSeconds * 1000).toISOString();

  // 库里有哈希用于校验，另存一份明文供管理员回看——
  // 丢了提取码就得重传文件，这个代价比"管理员能看见自己站的提取码"更高。
  const passcode = needsPasscode ? randomPasscode() : "";

  const row = {
    code,
    blob_key: blobKey,
    file_name: fileName,
    content_type: contentType,
    size_bytes: Math.round(size),
    status: "pending",
    passcode_hash: passcode ? hashCode(passcode, cfg.tokenSecret) : null,
    max_downloads: maxDownloads,
    expires_at: expiresAt,
    uploader_ip: ip,
  };

  let { error } = await db.from("transfers").insert({ ...row, passcode_plain: passcode || null });
  if (error && /passcode_plain/i.test(error.message || "")) {
    // 老库还没执行新版 schema.sql（没有 passcode_plain 列）：
    // 退回只存哈希，上传本身不能因为少一列而失败。
    ({ error } = await db.from("transfers").insert(row));
  }
  if (error) return fail(`写入记录失败：${error.message}`, 500);

  const { url } = await store.createUploadUrl(blobKey, {
    expireSeconds: cfg.uploadUrlTtlSeconds,
    contentType,
  });

  // 兜底等待（不阻塞结果正确性，只是让回收尽量完成）
  if (typeof waitUntil === "function") waitUntil(sweepTask);
  else await sweepTask;

  return json({
    code,
    blobKey,
    uploadUrl: url,
    expiresAt,
    uploadExpiresAt,
    maxDownloads,
    passcode: passcode || null,
    shareUrl: `${originOf(request, cfg.baseUrl)}/d/${code}`,
  });
}
