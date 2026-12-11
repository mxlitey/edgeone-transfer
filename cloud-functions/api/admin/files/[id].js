import { getDb, rpcValue, isMissingFunction } from "../../../lib/db.js";
import { getBlobStore } from "../../../lib/blob.js";
import { removeTransfer } from "../../../lib/gc.js";
import { requireAdmin } from "../../../lib/security.js";
import { json, fail, readJson, methodNotAllowed } from "../../../lib/http.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function onRequest({ request, params, env }) {
  const admin = requireAdmin(request, env);
  if (!admin) return fail("未授权", 401);

  const id = String(params?.id || "").trim();
  // 非法 ID 直接当"不存在"：让它进到库里只会换来一条 22P02 语法错误
  if (!UUID.test(id)) return fail("记录不存在", 404);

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
    patch.p_max_downloads = value;
  }

  if (body.expiresAt != null) {
    const ts = new Date(body.expiresAt).getTime();
    if (!Number.isFinite(ts) || ts <= Date.now()) {
      return fail("过期时间必须晚于当前时间");
    }
    patch.p_expires_at = new Date(ts).toISOString();
  }

  if (body.note != null) {
    patch.p_note = String(body.note).slice(0, 200);
  }

  if (Object.keys(patch).length === 0) return fail("没有可更新的字段");

  // 改字段 + 回读 + 推文件保留期，一次往返（原来是两次）
  const { data, error } = await db.rpc("patch_transfer", { p_id: id, ...patch });
  if (error) {
    if (isMissingFunction(error)) return fail("服务正在升级，请稍后再试", 503);
    return fail(error.message, 500);
  }

  const value = rpcValue(data);
  if (!value?.ok || !value.row) return fail("记录不存在", 404);

  const { passcode_hash: passcodeHash, ...rest } = value.row;
  return json({
    ok: true,
    item: {
      ...rest,
      hasPasscode: Boolean(passcodeHash),
      remainingDownloads: Math.max(0, rest.max_downloads - rest.download_count),
      expired: new Date(rest.expires_at).getTime() <= Date.now(),
    },
  });
}
