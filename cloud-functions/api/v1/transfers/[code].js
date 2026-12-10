import { getDb } from "../../../lib/db.js";
import { getBlobStore } from "../../../lib/blob.js";
import { requireApiKey } from "../../../lib/auth.js";
import { findTransfer, toPublicRow } from "../../../lib/transfer-query.js";
import { removeTransfer } from "../../../lib/gc.js";
import { json, fail, methodNotAllowed } from "../../../lib/http.js";

// GET    /api/v1/transfers/:code —— 查询单个分享状态
// DELETE /api/v1/transfers/:code —— 删除分享（对象与记录一并回收）
export async function onRequest({ request, params, env }) {
  const auth = requireApiKey(request, env);
  if (!auth.ok) return fail(auth.error, auth.status);

  const code = String(params?.code || "").trim();
  if (!code) return fail("缺少短码", 400);

  const db = getDb(env);

  if (request.method === "GET") {
    try {
      const row = await findTransfer(db, code);
      if (!row) return fail("记录不存在", 404);
      return json({ item: toPublicRow(row) });
    } catch (error) {
      return fail(error.message, 500);
    }
  }

  if (request.method === "DELETE") {
    try {
      const row = await findTransfer(db, code);
      if (!row) return fail("记录不存在", 404);
      const result = await removeTransfer(db, getBlobStore(env), row);
      if (!result.removed) return fail(`删除失败：${result.reason}`, 500);
      return json({ ok: true, code });
    } catch (error) {
      return fail(error.message, 500);
    }
  }

  return methodNotAllowed(["GET", "DELETE"]);
}
