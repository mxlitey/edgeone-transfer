import { getDb } from "../../lib/db.js";
import { requireApiKey } from "../../lib/auth.js";
import { listTransfers } from "../../lib/transfer-query.js";
import { json, fail, methodNotAllowed } from "../../lib/http.js";

// GET /api/v1/transfers —— 分页列出全部分享
export async function onRequest({ request, env }) {
  if (request.method !== "GET") return methodNotAllowed(["GET"]);

  const auth = requireApiKey(request, env);
  if (!auth.ok) return fail(auth.error, auth.status);

  const url = new URL(request.url);
  const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(url.searchParams.get("pageSize")) || 20));
  const status = url.searchParams.get("status") || "";
  const q = url.searchParams.get("q") || "";

  const db = getDb(env);
  try {
    const result = await listTransfers(db, { page, pageSize, status, q });
    return json(result);
  } catch (error) {
    return fail(error.message, 500);
  }
}
