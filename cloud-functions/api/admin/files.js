import { getDb } from "../../lib/db.js";
import { requireAdmin } from "../../lib/security.js";
import { listTransfers } from "../../lib/transfer-query.js";
import { json, fail, methodNotAllowed } from "../../lib/http.js";

export async function onRequest({ request, env }) {
  const admin = requireAdmin(request, env);
  if (!admin) return fail("未授权", 401);
  if (request.method !== "GET") return methodNotAllowed(["GET"]);

  const url = new URL(request.url);
  const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(url.searchParams.get("pageSize")) || 10));
  const status = url.searchParams.get("status") || "";
  const q = url.searchParams.get("q") || "";

  const db = getDb(env);

  try {
    // 管理后台要看提取码明文（用户丢了提取码得能找回），MCP 与 v1 API 不给。
    const result = await listTransfers(db, { page, pageSize, status, q, withPasscode: true });
    const { data: stats } = await db.rpc("transfer_stats");
    return json({ ...result, stats: stats || null });
  } catch (error) {
    return fail(error.message, 500);
  }
}
