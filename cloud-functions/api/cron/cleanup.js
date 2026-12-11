import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { safeEqual } from "../../lib/security.js";
import { json, fail, methodNotAllowed } from "../../lib/http.js";
import { runFullSweep } from "../../lib/gc.js";

const DAY = 24 * 3600 * 1000;
const RATE_LOG_TTL = 2 * DAY;

export async function onRequest({ request, env }) {
  if (!["POST", "GET"].includes(request.method)) return methodNotAllowed(["POST"]);

  // 配了 CRON_SECRET 才强制校验；平台内部触发不带自定义头
  if (env.CRON_SECRET) {
    const given = request.headers.get("x-cron-secret") || "";
    if (!safeEqual(given, env.CRON_SECRET)) return fail("未授权", 401);
  }

  const cfg = getConfig(env);
  const db = getDb(env);
  const store = getBlobStore(env);

  const sweep = await runFullSweep(db, store, cfg.pendingTtlSeconds);

  await db
    .from("rate_limit_events")
    .delete()
    .lt("created_at", new Date(Date.now() - RATE_LOG_TTL).toISOString());

  // 批量删除函数没建：过期记录一条都没清，这是配置错误，不能报 ok
  if (sweep.missing) {
    console.error(
      "[cron] 缺少数据库函数 transfer_shared_many / drop_transfers，请执行 db/schema.sql",
    );
    return json({ ok: false, error: "清理函数缺失，请执行 db/schema.sql", ...sweep }, 503);
  }

  return json({ ok: true, ...sweep });
}
