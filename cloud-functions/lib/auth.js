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
 * 鉴权是可选的，Key 决定的是"配额层级"，不是"能不能用"：
 *
 *   带了合法 Key → keyed = true，跳过限流（视为可信的自动化调用方）
 *   没带 Key     → 匿名放行，bucket 与网页共用 upload:<ip>，配额完全一致
 *   带了错 Key   → 401。绝不静默降级成匿名——调用方会误以为自己有权限，
 *                  实际却按 IP 排着更紧的限流，排查起来毫无线索。
 *   服务端没配 Key 却收到 Key → 401 并说明，避免误以为"服务端没开就该放行"。
 */
export function resolveAuth(request, env) {
  const cfg = getConfig(env);
  const given = readApiKey(request);

  if (!given) return { ok: true, keyed: false, fingerprint: "" };

  if (!cfg.apiKeys.length) {
    return {
      ok: false,
      status: 401,
      error: "服务端未配置任何 API Key；如需免鉴权调用，请不要发送 X-API-Key 请求头",
    };
  }

  if (!cfg.apiKeys.some((key) => safeEqual(given, key))) {
    return { ok: false, status: 401, error: "API Key 无效" };
  }

  return { ok: true, keyed: true, fingerprint: fingerprint(given) };
}

// 用指纹做限流桶：既能把不同 key 的配额分开，又不需要把原值写进数据库
export function fingerprint(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 16);
}
