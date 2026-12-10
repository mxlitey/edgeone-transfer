import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { json, fail, readJson, getIp, methodNotAllowed } from "../../lib/http.js";
import { removeTransfer } from "../../lib/gc.js";

// 中途中止上传：前端在 PUT 失败 / 用户取消 / 关闭确认流程时调用。
// 幂等设计——重复调用或记录已不存在都返回 ok，调用方无需关心时序。
export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  return handle(ctx);
}

export async function handle({ request, env }, options = {}) {
  const db = getDb(env);
  const ip = getIp(request);
  const body = await readJson(request);
  const code = typeof body.code === "string" ? body.code.trim() : "";

  if (!code) return fail("缺少短码");

  const { data: row, error } = await db
    .from("transfers")
    .select("id, code, blob_key, status, uploader_ip")
    .eq("code", code)
    .maybeSingle();
  if (error) return fail(error.message, 500);
  if (!row) return json({ ok: true, released: false, reason: "记录不存在" });

  if (!options.skipIpCheck && row.uploader_ip && row.uploader_ip !== ip) {
    return fail("无权中止该上传", 403);
  }
  // 只回收未完成的上传；已就绪的文件属于用户资产，必须走管理端删除
  if (row.status !== "pending") {
    return json({ ok: true, released: false, reason: `状态为 ${row.status}，不回收` });
  }

  const store = getBlobStore(env);
  const result = await removeTransfer(db, store, row);
  if (!result.removed) return fail(`回收失败：${result.reason}`, 500);

  return json({ ok: true, released: true, code });
}
