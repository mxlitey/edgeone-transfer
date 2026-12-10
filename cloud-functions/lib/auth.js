import { createHash } from "node:crypto";
import { getConfig } from "./config.js";
import { safeEqual } from "./security.js";

// 只在服务端之间传递：X-API-Key 或 Authorization: Bearer <key>
export function readApiKey(request) {
  const header = request.headers.get("x-api-key");
  if (header && header.trim()) return header.trim();
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return "";
}

/**
 * API Key 校验结果分三种，而不是简单的 true/false：
 * 未配置 → 503（部署者需要知道"没开 API"，而不是以为自己 key 错了）
 * 未提供 / 不匹配 → 401
 */
export function requireApiKey(request, env) {
  const cfg = getConfig(env);
  if (!cfg.apiKeys.length) {
    return {
      ok: false,
      status: 503,
      error: "API 未启用：请在项目环境变量中配置 TRANSFER_API_KEYS",
    };
  }

  const given = readApiKey(request);
  if (!given) return { ok: false, status: 401, error: "缺少 X-API-Key 请求头" };

  const matched = cfg.apiKeys.some((key) => safeEqual(given, key));
  if (!matched) return { ok: false, status: 401, error: "API Key 无效" };

  return { ok: true, fingerprint: fingerprint(given) };
}

// 用指纹做限流桶：既能把不同 key 的配额分开，又不需要把原值写进数据库
export function fingerprint(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 16);
}
