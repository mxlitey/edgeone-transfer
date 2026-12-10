import { requireApiKey } from "../../lib/auth.js";
import { fail, methodNotAllowed } from "../../lib/http.js";
import { handle as createUpload } from "../upload/init.js";

// POST /api/v1/uploads —— 创建一次上传，返回预签名 uploadUrl 与短码
export async function onRequest(ctx) {
  const { request, env } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);

  const auth = requireApiKey(request, env);
  if (!auth.ok) return fail(auth.error, auth.status);

  return createUpload(ctx, {
    bucket: `upload:api:${auth.fingerprint}`,
    limit: 60,
    windowSeconds: 600,
  });
}
