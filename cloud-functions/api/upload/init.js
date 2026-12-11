import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { hashCode, randomPasscode } from "../../lib/security.js";
import { allocateCode } from "../../lib/code.js";
import { createFile, findReusableFile, newBlobKey, touchFileExpiry } from "../../lib/files.js";
import { json, fail, readJson, getIp, methodNotAllowed, originOf } from "../../lib/http.js";
import { hitRateLimit } from "../../lib/rate.js";
import { sweepPending } from "../../lib/gc.js";

// 每次上传顺带回收几条僵尸上传：不依赖 cron 频率，也不额外占用一次函数调用
const PIGGYBACK_SWEEP = 3;

/** 内容指纹只接受 64 位十六进制，其余一律视为"没提供"（老客户端不传也能正常上传） */
function normalizeHash(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-f0-9]{64}$/.test(text) ? text : "";
}

/**
 * 写记录，并在老库缺列时自动降级。
 *
 * 线上的表可能还没跑迁移脚本（没有 passcode_plain / file_id），
 * 这时数据库会点名是哪一列不存在。上传不该因为少一列就失败：
 * 去掉那一列再写一次，功能退化成"没有这个增强"而已。
 */
async function insertRow(db, row) {
  const payload = { ...row };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { error } = await db.from("transfers").insert(payload);
    if (!error) return null;

    const message = String(error.message || "");
    const missing = ["passcode_plain", "file_id"].filter(
      (column) => Object.hasOwn(payload, column) && message.includes(column),
    );
    if (missing.length === 0) return error;
    for (const column of missing) delete payload[column];
  }
  return new Error("写入记录失败");
}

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

  const expiresAt = new Date(Date.now() + cfg.ttlSeconds * 1000).toISOString();
  const uploadExpiresAt = new Date(Date.now() + cfg.uploadUrlTtlSeconds * 1000).toISOString();

  // 库里有哈希用于校验，另存一份明文供管理员回看——
  // 丢了提取码就得重传文件，这个代价比"管理员能看见自己站的提取码"更高。
  const passcode = needsPasscode ? randomPasscode() : "";

  // 内容指纹：只认 64 位十六进制，其它一律当作"调用方没提供"。
  const contentHash = normalizeHash(body.contentHash);
  const sizeBytes = Math.round(size);

  // 文件元信息单独一张表：一个 Blob 一行，多条分享引用它。
  // 表还没建（迁移没跑）时这几个调用都返回 null，下面自动退回单表的老结构。
  let file = contentHash ? await findReusableFile(db, contentHash, sizeBytes) : null;
  const deduped = Boolean(file);

  let blobKey = file?.blob_key || "";
  if (!blobKey) {
    blobKey = newBlobKey();
    file = await createFile(db, {
      blobKey,
      contentHash,
      contentType,
      sizeBytes,
      expiresAt,
      ip,
    });
  }
  const fileId = file?.id || null;

  // 无论复用还是新建，都要让文件保留期覆盖这条分享的到期时间
  await touchFileExpiry(db, fileId, expiresAt);

  if (deduped) {
    // 秒传：新记录直接指向已有的 Blob，状态就是 ready，不需要再走 PUT + confirm。
    // 存储里只有一份字节，而每条记录各自持有自己的短码、提取码、次数和有效期。
    const dedupedRow = {
      code,
      file_id: fileId,
      blob_key: blobKey,
      file_name: fileName,
      content_type: contentType,
      size_bytes: sizeBytes,
      status: "ready",
      passcode_hash: passcode ? hashCode(passcode, cfg.tokenSecret) : null,
      passcode_plain: passcode || null,
      max_downloads: maxDownloads,
      expires_at: expiresAt,
      uploader_ip: ip,
    };
    const insertError = await insertRow(db, dedupedRow);
    if (!insertError) {
      if (typeof waitUntil === "function") waitUntil(sweepTask);
      else await sweepTask;
      return json({
        code,
        blobKey,
        deduped: true,
        uploadUrl: null,
        expiresAt,
        uploadExpiresAt,
        maxDownloads,
        passcode: passcode || null,
        shareUrl: `${originOf(request, cfg.baseUrl)}/d/${code}`,
      });
    }
    // 复用这条路走不通（写库失败）就退回普通上传，让用户还能把文件传上去
  }

  const row = {
    code,
    file_id: fileId,
    blob_key: blobKey,
    file_name: fileName,
    content_type: contentType,
    size_bytes: sizeBytes,
    status: "pending",
    passcode_hash: passcode ? hashCode(passcode, cfg.tokenSecret) : null,
    passcode_plain: passcode || null,
    max_downloads: maxDownloads,
    expires_at: expiresAt,
    uploader_ip: ip,
  };

  const writeError = await insertRow(db, row);
  if (writeError) return fail(`写入记录失败：${writeError.message}`, 500);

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
