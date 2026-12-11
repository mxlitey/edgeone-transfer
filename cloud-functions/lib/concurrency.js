// 有界并发跑一批异步任务。
//
// 为什么需要：cron 的删除路径每条都要问一次对象存储，串行时
// 300 条 × 单条约 0.9s ≈ 270s，直接越过 maxDuration 的 120s，
// 被硬杀后会留下一批"记录还在、对象已删"的鬼记录。
// 对象删除彼此没有依赖，并发是唯一能把耗时压回预算内的办法；
// 但无上限并发会打爆存储连接，所以按批推进——一批里最慢的那个决定整批。

const DELETE_CONCURRENCY = 8;

export async function forEachLimit(items, limit, worker) {
  if (!items.length) return;
  const size = Math.max(1, Math.min(limit, items.length));
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map((item) => worker(item)));
  }
}

export { DELETE_CONCURRENCY };
