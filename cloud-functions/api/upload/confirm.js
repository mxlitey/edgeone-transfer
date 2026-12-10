import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { json, fail, readJson, getIp, methodNotAllowed, originOf } from "../../lib/http.js";
import { removeTransfer } from "../../lib/gc.js";

export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  return handle(ctx);
}

export async function handle({ request, env }, options = {}) {
  const cfg = getConfig(env);
  const db = getDb(env);
  const ip = getIp(request);
  const body = await readJson(request);
  const code = typeof body.code === "string" ? body.code.trim() : "";

  if (!code) return fail("缺少短码");

  const { data: row, error } = await db
    .from("transfers")
    .select("*")
    .eq("code", code)
    .maybeSingle();
  if (error) return fail(error.message, 500);
  if (!row) return fail("找不到上传记录", 404);
  // API Key 已鉴权时不再校验来源 IP（服务端出口 IP 可能漂移）
  if (!options.skipIpCheck && row.uploader_ip && row.uploader_ip !== ip) {
    return fail("无权确认该上传", 403);
  }
  if (row.status === "ready") {
    return json({ ok: true, code, already: true, shareUrl: `${originOf(request, cfg.baseUrl)}/d/${row.code}` });
  }
  if (row.status !== "pending") return fail("当前状态不可确认", 409);

  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0 || size > cfg.maxFileBytes) {
    return fail("文件大小不合法", 413);
  }

  const store = getBlobStore(env);
  const listed = await store.list({ prefix: row.blob_key, consistency: "strong" });
  const exists = (listed?.blobs || []).some((blob) => blob.key === row.blob_key);

  if (!exists) {
    const age = Date.now() - new Date(row.created_at).getTime();
    if (age > cfg.pendingTtlSeconds * 1000) {
      // 对象没落地、上传窗口也已关闭：这条记录不可能再有价值，就地回收
      await removeTransfer(db, store, row);
      return fail("上传窗口已过期，请重新发起上传", 410);
    }
    return fail("文件尚未上传完成，请稍后重试", 409);
  }

  const { error: updateError } = await db
    .from("transfers")
    .update({ status: "ready", size_bytes: Math.round(size) })
    .eq("id", row.id);
  if (updateError) return fail(updateError.message, 500);

  return json({
    ok: true,
    code: row.code,
    expiresAt: row.expires_at,
    shareUrl: `${originOf(request, cfg.baseUrl)}/d/${row.code}`,
  });
}
