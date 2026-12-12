import { getDb } from "../../lib/db.js";
import { getConfig, MISSING_SECRET } from "../../lib/config.js";
import { signAdminToken, safeEqual } from "../../lib/security.js";
import { json, fail, readJson, getIp, methodNotAllowed } from "../../lib/http.js";
import { hitRateLimit } from "../../lib/rate.js";

const TOKEN_TTL = 12 * 3600;

export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  return handle(ctx);
}

async function handle({ request, env }) {
  const cfg = getConfig(env);
  const expected = cfg.adminPassword;
  if (!expected) return fail("服务端未配置 ADMIN_PASSWORD", 500);
  // 令牌签名密钥必填，且不再回退到登录密码：两者生命周期不同，共用一个值
  // 会导致"改密码 = 所有已发提取码失效"这种无声故障。
  if (!cfg.tokenSecret) return fail(MISSING_SECRET, 503);

  const db = getDb(env);
  const ip = getIp(request);
  // 这里必须 fail-closed：库不可用时降级放行，等于把管理密码变成无限次可猜。
  const limit = await hitRateLimit(db, `admin-login:${ip}`, 5, 900, { failClosed: true });
  if (!limit.allowed) {
    if (limit.degraded) return fail("服务暂时不可用，请稍后重试", 503);
    return fail("尝试次数过多，请 15 分钟后再试", 429);
  }

  const body = await readJson(request);
  const password = typeof body.password === "string" ? body.password : "";
  if (!safeEqual(password, expected)) return fail("密码错误", 401);

  const token = signAdminToken(cfg.tokenSecret, TOKEN_TTL);
  return json({ token, expiresIn: TOKEN_TTL });
}
