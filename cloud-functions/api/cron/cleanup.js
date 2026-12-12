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
// 改成库内闸门，一天一次。谁触发都一样：匿名把这次额度用掉，跑的还是同一轮清理，
// 平台那次拿到的 skipped 并不损失功能——他想要的效果和他自己触发是一回事。
// 取一天而不是一小时，是为了别让匿名能把这份重活从 1 次/天提到 24 次/天。
// 代价是失败要等次日；中途失败靠 init 的 piggyback（每次 3 条）与打开链接时的
// 就地回收兜着，不至于积一整天的量。
//
// 分桶按"上海日历日"，不用滚动 24 小时：滚动窗口下任何一次手工触发
// （比如上午十点 curl 了一下）都会把下一次允许时间推到次日十点，于是次日 02:00
// 的平台调度被跳过——一天没清理。按日期分桶是"每天一个额度"，
// 今天的额度用掉不影响明天 02:00。globals 的时区与 edgeone.json 的 schedules 一致。
const GATE_WINDOW = 86400;

function gateBucket() {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  return `cron:cleanup:${day}`;
}

export async function onRequest({ request, env }) {
  // 注释与实现保持一致：只接受 POST。以前允许 GET，返回的 405 却写着"仅支持 POST"。
  if (request.method !== "POST") return methodNotAllowed(["POST"]);

  const cfg = getConfig(env);
  const db = getDb(env);

  // fail-closed：库不可用时这轮清理本来也跑不动（sweep 全部依赖库），
  // 放行只会让每次调用都白跑一遍 store.list()，把故障放大。
  const gate = await hitRateLimit(db, gateBucket(), 1, GATE_WINDOW, { failClosed: true });
  if (!gate.allowed) {
    // 不是错误：本日内已经跑过一轮。回 200 让平台调度看到成功，
    // 免得把"限流"读成"任务失败"而触发告警或重试风暴。
    const why = gate.degraded ? "数据库不可用，本轮跳过" : "本日内已清理";
    return json({ ok: true, skipped: why, retryAfter: gate.retryAfter });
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
