import { requireApiKey } from "../../../lib/auth.js";
import { fail, methodNotAllowed } from "../../../lib/http.js";
import { handle as confirmUpload } from "../../upload/confirm.js";

// POST /api/v1/uploads/confirm —— 对象已 PUT 完成，确认后转为 ready
export async function onRequest(ctx) {
  const { request, env } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);

  const auth = requireApiKey(request, env);
  if (!auth.ok) return fail(auth.error, auth.status);

  // API Key 已鉴权，来源 IP 不再作为确认条件（服务端出口 IP 可能漂移）
  return confirmUpload(ctx, { skipIpCheck: true });
}
