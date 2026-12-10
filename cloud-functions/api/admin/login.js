import { getDb } from "../../lib/db.js";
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
  const expected = env.ADMIN_PASSWORD;
  if (!expected) return fail("服务端未配置 ADMIN_PASSWORD", 500);

  const db = getDb(env);
  const ip = getIp(request);
  const limit = await hitRateLimit(db, `admin-login:${ip}`, 5, 900);
  if (!limit.allowed) return fail("尝试次数过多，请 15 分钟后再试", 429);

  const body = await readJson(request);
  const password = typeof body.password === "string" ? body.password : "";
  if (!safeEqual(password, expected)) return fail("密码错误", 401);

  const token = signAdminToken(env.ADMIN_TOKEN_SECRET || expected, TOKEN_TTL);
  return json({ token, expiresIn: TOKEN_TTL });
}
