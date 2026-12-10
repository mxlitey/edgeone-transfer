import { randomUUID } from "node:crypto";
import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { hashCode } from "../../lib/security.js";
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
  const rawPasscode = typeof body.passcode === "string" ? body.passcode.trim() : "";
  const maxDownloads = body.maxDownloads == null ? 2 : Number(body.maxDownloads);

  if (!fileName || fileName.length > 255) return fail("文件名无效");
  if (!Number.isFinite(size) || size <= 0) return fail("文件大小无效");
  if (size > cfg.maxFileBytes) return fail("文件超过 25MB 上限", 413);
  if (!Number.isInteger(maxDownloads) || maxDownloads < 1 || maxDownloads > 10) {
    return fail("下载次数需为 1-10 的整数");
  }
  if (rawPasscode && (rawPasscode.length < 4 || rawPasscode.length > 32)) {
    return fail("提取码需为 4-32 位");
  }

  const bucket = options.bucket || `upload:${ip}`;
  const limitCount = options.limit ?? 10;
  const windowSeconds = options.windowSeconds ?? 600;
  const limit = await hitRateLimit(db, bucket, limitCount, windowSeconds);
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

  const { error } = await db.from("transfers").insert({
    code,
    blob_key: blobKey,
    file_name: fileName,
    content_type: contentType,
    size_bytes: Math.round(size),
    status: "pending",
    passcode_hash: rawPasscode ? hashCode(rawPasscode, cfg.tokenSecret) : null,
    max_downloads: maxDownloads,
    expires_at: expiresAt,
    uploader_ip: ip,
  });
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
    shareUrl: `${originOf(request, cfg.baseUrl)}/d/${code}`,
  });
}
