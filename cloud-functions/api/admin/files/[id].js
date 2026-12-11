import { getDb } from "../../../lib/db.js";
import { getBlobStore } from "../../../lib/blob.js";
import { removeTransfer } from "../../../lib/gc.js";
import { touchFileExpiry } from "../../../lib/files.js";
import { requireAdmin } from "../../../lib/security.js";
import { json, fail, readJson, methodNotAllowed } from "../../../lib/http.js";

export async function onRequest({ request, params, env }) {
  const admin = requireAdmin(request, env);
  if (!admin) return fail("未授权", 401);

  const id = String(params?.id || "").trim();
  if (!id) return fail("缺少记录 ID");

  if (request.method === "DELETE") {
    return removeFile({ env, id });
  }
  if (request.method === "PATCH") {
    return updateFile({ request, env, id });
  }
  return methodNotAllowed(["PATCH", "DELETE"]);
}

async function removeFile({ env, id }) {
  const db = getDb(env);
  const { data: row, error } = await db
    .from("transfers")
    .select("id, blob_key")
    .eq("id", id)
    .maybeSingle();
  if (error) return fail(error.message, 500);
  if (!row) return fail("记录不存在", 404);

  // 对象删除失败时保留记录，让 cron 下一轮重试。
  // 若反过来"删记录成功、删对象失败"，那个对象就失去了索引，永远回收不到。
  const store = getBlobStore(env);
  const result = await removeTransfer(db, store, row);
  if (!result.removed) return fail(`文件删除失败：${result.reason}`, 500);

  return json({ ok: true, id });
}

async function updateFile({ request, env, id }) {
  const db = getDb(env);
  const body = await readJson(request);
  const patch = {};

  if (body.maxDownloads != null) {
    const value = Number(body.maxDownloads);
    if (!Number.isInteger(value) || value < 1 || value > 10) {
      return fail("下载次数需为 1-10 的整数");
    }
    patch.max_downloads = value;
  }

  if (body.expiresAt != null) {
    const ts = new Date(body.expiresAt).getTime();
    if (!Number.isFinite(ts) || ts <= Date.now()) {
      return fail("过期时间必须晚于当前时间");
    }
    patch.expires_at = new Date(ts).toISOString();
  }

  if (body.status != null) {
    if (!["ready", "disabled"].includes(body.status)) {
      return fail("状态仅支持 ready / disabled");
    }
    patch.status = body.status;
  }

  if (body.note != null) {
    patch.note = String(body.note).slice(0, 200);
  }

  if (Object.keys(patch).length === 0) return fail("没有可更新的字段");

  const { data, error } = await db
    .from("transfers")
    .update(patch)
    .eq("id", id)
    .select()
    .maybeSingle();
  if (error) return fail(error.message, 500);
  if (!data) return fail("记录不存在", 404);

  // 延期后文件行的保留期要跟着往后走，否则分享还在、对象可能先被回收
  if (patch.expires_at) await touchFileExpiry(db, data.file_id, patch.expires_at);

  const { passcode_hash: _omit, ...rest } = data;
  return json({
    ok: true,
    item: {
      ...rest,
      hasPasscode: Boolean(_omit),
      remainingDownloads: Math.max(0, data.max_downloads - data.download_count),
      expired: new Date(data.expires_at).getTime() <= Date.now(),
    },
  });
}
