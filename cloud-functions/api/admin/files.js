import { getDb } from "../../lib/db.js";
import { requireAdmin } from "../../lib/security.js";
import { fileTotals } from "../../lib/files.js";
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
    // 列表与统计并行：两者互不依赖，串起来只是白白多等一次往返。
    // 管理后台要看提取码明文（用户丢了提取码得能找回），MCP 与 v1 API 不给。
    const [result, statsResult] = await Promise.all([
      listTransfers(db, { page, pageSize, status, q, withPasscode: true }),
      db.rpc("transfer_stats"),
    ]);

    let stats = Array.isArray(statsResult.data) ? statsResult.data[0] : statsResult.data;

    // 统计函数没重建过时不会返回 files：文件数与占用空间直接按文件元数据表算，
    // 免得"文件总数"退回去数分享条数（同一份内容分享三次不该算三个文件）。
    if (!stats || stats.files == null) {
      const totals = await fileTotals(db);
      if (totals) stats = { ...(stats || {}), files: totals.files, bytes: totals.bytes };
    }

    return json({ ...result, stats: stats || null });
  } catch (error) {
    return fail(error.message, 500);
  }
}
