import { requireApiKey } from "../../../lib/auth.js";
import { fail, methodNotAllowed } from "../../../lib/http.js";
import { handle as abortUpload } from "../../upload/abort.js";

// POST /api/v1/uploads/abort —— 主动放弃一次未完成的上传，立即回收对象与记录
export async function onRequest(ctx) {
  const { request, env } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);

  const auth = requireApiKey(request, env);
  if (!auth.ok) return fail(auth.error, auth.status);

  return abortUpload(ctx, { skipIpCheck: true });
}
