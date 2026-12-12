import { getDb, rpcValue, isMissingFunction, isPermissionDenied } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig, MISSING_SECRET } from "../../lib/config.js";
import { hashCode, randomCode, randomPasscode } from "../../lib/security.js";
import { newBlobKey } from "../../lib/files.js";
import {
  json,
  fail,
  readJson,
  getIp,
  methodNotAllowed,
  originOf,
  serverError,
} from "../../lib/http.js";
import { sweepPending, removeTransfer } from "../../lib/gc.js";
import { findTransfer } from "../../lib/transfer-query.js";

// 每次上传顺带回收几条僵尸上传：不依赖 cron 频率，也不额外占用一次函数调用
const PIGGYBACK_SWEEP = 3;

// 短码撞库时换一个重试。概率约 1/10^9，重试纯粹是兜底：
// 分配与写入都在库里完成，客户端唯一能做的是"再问一次"。
const CODE_ATTEMPTS = 6;

// 取不到平台 IP 头时全站共用 unknown 桶（见 lib/http.js 的 getIp），
// 配额放宽到 3 倍，避免平台内部调用或本地开发把正常用户挤掉。
const UNKNOWN_IP_FACTOR = 3;

/** 内容指纹只接受 64 位十六进制 sha256；大小写与首尾空格在这里归一 */
function normalizeHash(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-f0-9]{64}$/.test(text) ? text : "";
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

  // 内容指纹必传。它不只是"去重的优化项"——没有它，这份内容就永远查不重，
  // 秒传能不能发生变成了"调用方有没有实现哈希"，而不是"这份内容是不是已经在库里"。
  // 所以这里不给兜底：算不出来就明确拒掉，让调用方去补，而不是静默退化成普通上传。
  const contentHash = normalizeHash(body.contentHash);
  if (!contentHash) {
    return fail("缺少 contentHash：需要文件内容的 sha256，64 位小写十六进制");
  }

  // 默认桶必须与网页完全一致（upload:<ip>），这样 MCP 匿名调用不会绕开网页配额，
  // 也不会另起一个桶导致"网页被限了、MCP 还能传"的口径分裂。
  const windowSeconds = options.windowSeconds ?? 600;
  const bucket = options.skipRateLimit ? null : options.bucket || `upload:${ip}`;
  const limitCount =
    (options.limit ?? 10) * (ip === "unknown" && !options.bucket ? UNKNOWN_IP_FACTOR : 1);

  // 提取码要落库的是 sha256(pepper + passcode)，pepper 就是 ADMIN_TOKEN_SECRET。
  // 没配就明确拒掉，而不是退化成无 pepper 的哈希——那样的记录日后必然比对不上，
  // 而症状是"提取码永远错误"，比当场报配置错误难查得多。
  if (needsPasscode && !cfg.tokenSecret) {
    return fail(MISSING_SECRET, 503);
  }

  const store = getBlobStore(env);

  // 僵尸回收与主流程并行，且挂在 waitUntil 上——它不该占用户的等待时间
  const sweepTask = sweepPending(db, store, cfg.pendingTtlSeconds, PIGGYBACK_SWEEP).catch(
    () => null,
  );

  const expiresAt = new Date(Date.now() + cfg.ttlSeconds * 1000).toISOString();
  const uploadExpiresAt = new Date(Date.now() + cfg.uploadUrlTtlSeconds * 1000).toISOString();

  // 库里有哈希用于校验，另存一份明文供管理员回看——
  // 丢了提取码就得重传文件，这个代价比"管理员能看见自己站的提取码"更高。
  const passcode = needsPasscode ? randomPasscode() : "";

  // 限流 → 内容去重（秒传）→ 登记文件行 → 建分享记录，全在库里一次完成。
  // 之前这是七次串行往返：限流 → 分短码 → 查指纹 → 写 files → 读回 files
  // → 查文件保留期 → 写 transfers，每一次都得等上一次的结果。
  const args = {
    p_blob_key: newBlobKey(),
    p_file_name: fileName,
    p_content_type: contentType,
    p_size_bytes: Math.round(size),
    p_content_hash: contentHash,
    p_passcode_hash: passcode ? hashCode(passcode, cfg.tokenSecret) : null,
    p_passcode_plain: passcode || null,
    p_max_downloads: maxDownloads,
    // 传有效期秒数而不是时间戳：库自己算 now() + ttl，
    // 省掉一次字符串到 timestamptz 的转换，也保证两个到期时间同源
    p_ttl_seconds: cfg.ttlSeconds,
    p_uploader_ip: ip,
    p_rate_bucket: bucket,
    p_rate_limit: limitCount,
    p_window_seconds: windowSeconds,
  };

  let result = null;
  let code = "";
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    code = randomCode(7);
    const { data, error } = await db.rpc("begin_upload", { ...args, p_code: code });
    if (error) {
      if (isMissingFunction(error)) return fail("服务正在升级，请稍后再试", 503);
      // 权限不足要说清楚：症状是"写入记录失败"，但原因其实是 08.sql 里那句
      // revoke 之后没有把执行权授给 PostgREST 的角色，少一句 grant。
      if (isPermissionDenied(error)) {
        console.error(`[init] 库函数执行权缺失：${error.message}`);
        return fail("数据库权限未就绪：请按 db/sql/08.sql 末尾的说明为应用角色授权", 503);
      }
      return serverError("init", error, "写入记录失败，请稍后再试");
    }
    result = rpcValue(data);
    // 短码冲突就换一个再问；其余结论（成功 / 限流）没有必要重试
    if (result?.ok || result?.reason !== "code_conflict") break;
  }

  if (!result) return fail("写入记录失败：数据库未返回结果", 500);

  if (!result.ok) {
    if (result.reason === "rate") {
      return json({ error: "上传过于频繁，请稍后再试" }, 429, {
        "retry-after": String(result.retryAfter || windowSeconds),
      });
    }
    if (result.reason === "code_conflict") return fail("短码分配失败，请重试", 500);
    return fail("写入记录失败，请稍后再试", 500);
  }

  const finalCode = result.code || code;
  const finalBlobKey = result.blob_key;

  // 秒传命中时不必再签发上传地址：字节已经在存储里，记录直接就是 ready
  let uploadUrl = null;
  if (!result.deduped) {
    try {
      const created = await store.createUploadUrl(finalBlobKey, {
        expireSeconds: cfg.uploadUrlTtlSeconds,
        contentType,
      });
      uploadUrl = created?.url || null;
    } catch (error) {
      uploadUrl = null;
      console.error(`[init] 签发上传地址失败：${error?.message || error}`);
    }
    if (!uploadUrl) {
      // 记录已经写进库了，但它对应的上传地址从来没有发给任何人 —— 不回收的话
      // 这条 pending 要等 20 分钟才被 sweepPending 捡走，中间一直占着一行。
      //
      // 必须按短码把 transfers 行读回来再删：`result.file_id` 是 **files.id**。
      // 拿它当 transfers.id 用，`transfer_shared(K, files.id)` 恒为真（那条记录的
      // id 当然不等于 files.id，于是"有人在用"成立）、`drop_transfer` 的
      // `where id = p_id` 又匹配不到任何行 —— 整次调用返回成功，实际一条都没删。
      // 只在签发失败的路径上多一次读库，可以接受；换成错误 id 是静默空转。
      const row = await findTransfer(db, finalCode).catch(() => null);
      if (row) await removeTransfer(db, store, row);
      return fail("签发上传地址失败，请重试", 500);
    }
  }

  // 兜底等待（不阻塞结果正确性，只是让回收尽量完成）
  if (typeof waitUntil === "function") waitUntil(sweepTask);
  else await sweepTask;

  return json({
    code: finalCode,
    blobKey: finalBlobKey,
    deduped: Boolean(result.deduped),
    uploadUrl,
    expiresAt,
    uploadExpiresAt,
    maxDownloads,
    passcode: passcode || null,
    shareUrl: `${originOf(request, cfg.baseUrl)}/d/${finalCode}`,
  });
}
