import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { json, methodNotAllowed } from "../../lib/http.js";
import { hitRateLimit } from "../../lib/rate.js";
import { runFullSweep } from "../../lib/gc.js";

const DAY = 24 * 3600 * 1000;
const RATE_LOG_TTL = 2 * DAY;

// 全量对账是重活（遍历记录 + 遍历对象存储 + 批量删除），不能让陌生人反复触发。
// 但也不能靠密钥挡：平台的 schedules 只支持 path/method/payload/timezone，
// **带不了自定义请求头**，所以用 x-cron-secret 当硬门等于让定时任务永远 401。
// （这个坑踩过：一天一次的清理从上线起就没成功执行过。）
//
// 改成库内闸门：一小时最多一次。谁触发都一样，匿名狂刷只会连续拿到 skipped；
// 而"中途失败"一小时后还能重试，比"精确每天一次"更贴合实际。
const GATE_WINDOW = 3600;
const GATE_BUCKET = "cron:cleanup";

export async function onRequest({ request, env }) {
  // 注释与实现保持一致：只接受 POST。以前允许 GET，返回的 405 却写着"仅支持 POST"。
  if (request.method !== "POST") return methodNotAllowed(["POST"]);

  const cfg = getConfig(env);
  const db = getDb(env);

  const gate = await hitRateLimit(db, GATE_BUCKET, 1, GATE_WINDOW);
  if (!gate.allowed) {
    // 不是错误：本小时内已经跑过一轮。回 200 让平台调度看到成功，
    // 免得把"限流"读成"任务失败"而触发告警或重试风暴。
    return json({ ok: true, skipped: "本小时内已清理", retryAfter: gate.retryAfter });
  }

  const store = getBlobStore(env);
  const sweep = await runFullSweep(db, store, cfg.pendingTtlSeconds);

  await db
    .from("rate_limit_events")
    .delete()
    .lt("created_at", new Date(Date.now() - RATE_LOG_TTL).toISOString());

  // 批量删除函数没建：过期记录一条都没清，这是配置错误，不能报 ok
  if (sweep.missing) {
    console.error(
      "[cron] 缺少数据库函数 expire_transfers / drop_transfers，请执行 db/schema.sql",
    );
    return json({ ok: false, error: "清理函数缺失，请执行 db/schema.sql", ...sweep }, 503);
  }

  return json({ ok: true, ...sweep });
}
