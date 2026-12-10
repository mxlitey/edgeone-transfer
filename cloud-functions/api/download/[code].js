import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { hashCode } from "../../lib/security.js";
import { json, fail, readJson, getIp, methodNotAllowed } from "../../lib/http.js";
import { hitRateLimit } from "../../lib/rate.js";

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
  const passcode = typeof body.passcode === "string" ? body.passcode : "";

  const { data: row, error } = await db
    .from("transfers")
    .select("*")
    .eq("code", code)
    .maybeSingle();
  if (error) return fail(error.message, 500);
  if (!row || row.status === "deleted") return fail("文件不存在或已删除", 404);
  if (row.status === "pending") return fail("文件正在准备中，请稍后再试", 409);
  if (row.status === "disabled") return fail("该分享已被管理员停用", 410);
  if (new Date(row.expires_at).getTime() <= Date.now()) return fail("链接已过期", 410);

  let passcodeHash = null;
  if (row.passcode_hash) {
    const limit = await hitRateLimit(db, `passcode:${ip}:${code}`, 8, 600);
    if (!limit.allowed) return fail("尝试过于频繁，请 10 分钟后再试", 429);
    if (!passcode) return json({ error: "需要提取码", requiresPasscode: true }, 401);
    passcodeHash = hashCode(passcode, cfg.tokenSecret);
    if (passcodeHash !== row.passcode_hash) {
      return json({ error: "提取码错误", requiresPasscode: true }, 403);
    }
  }

  // 原子扣减：判断与自增在同一条 UPDATE 里完成，并发下不会超发
  const { data: claimed, error: rpcError } = await db.rpc("claim_download", {
    p_code: code,
    p_passcode_hash: passcodeHash,
  });
  if (rpcError) return fail(rpcError.message, 500);

  const record = Array.isArray(claimed) ? claimed[0] : claimed;
  if (!record) return fail("下载次数已用完或链接已失效", 410);

  const store = getBlobStore(env);
  const stream = await store.get(record.blob_key, { type: "stream", consistency: "strong" });
  if (!stream) return fail("文件已丢失，请联系管理员", 404);

  const encodedName = encodeURIComponent(record.file_name || "download");
  const remaining = Math.max(0, record.max_downloads - record.download_count);

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": record.content_type || "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodedName}`,
      "cache-control": "no-store",
      "x-downloads-remaining": String(remaining),
      "access-control-expose-headers": "content-disposition, x-downloads-remaining",
    },
  });
}
