import { randomUUID } from "node:crypto";
import { DELETE_CONCURRENCY, forEachLimit } from "./concurrency.js";

// 一个 Blob 一行：文件本身的元信息（内容指纹、类型、大小、上传时间、保留期限）。
// 分享记录只引用它，不再各自复制一份"这个文件长什么样"。
//
// 常规读写（查重、登记、推保留期）都已搬进 `begin_upload` / `confirm_upload` /
// `patch_transfer` 三个库函数——它们要在一个事务里互相看见中间结果，
// 拆成多次 HTTPS 往返既慢又会在并发下打架。
// 这个文件只留下库函数用不到的两件事：生成 Blob 键，以及 cron 的孤儿对账。

export function newBlobKey() {
  return `files/${randomUUID()}`;
}

/**
 * 回收"没人引用且已过保留期"的文件行及其对象。
 *
 * 为什么要过保留期这道闸：上传是"先建 files 行、再建 transfers 行"，
 * 中间那一瞬文件确实没有引用者。不设闸就会把正在上传的文件删掉。
 *
 * 为什么循环：单轮只取 limit 条，cron 一天跑一次，超过 limit 的积压会永远
 * 排在队尾（每轮都从最老的 100 条开始，删完才轮到后面的）。所以一轮之内
 * 连续跑几遍，直到某一遍不满批、或者时间预算用完为止。
 */
const DROP_BATCH = 100;
const MAX_PASSES = 5;
const PASS_BUDGET_MS = 60_000;

export async function sweepOrphanFiles(db, store, limit = DROP_BATCH) {
  const started = Date.now();
  let total = 0;
  let scannedTotal = 0;

  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const one = await sweepOrphanFilesOnce(db, store, limit);
    if (one.skipped) return { ...one, removed: total, scanned: scannedTotal };
    scannedTotal += one.scanned || 0;
    total += one.removed || 0;
    // 不满批说明已经清干净，或没有可删的
    if ((one.removed || 0) < limit) break;
    if (Date.now() - started > PASS_BUDGET_MS) break;
  }

  return { scanned: scannedTotal, removed: total };
}

async function sweepOrphanFilesOnce(db, store, limit) {
  const now = new Date().toISOString();
  const { data: rows, error } = await db
    .from("files")
    .select("id, blob_key")
    .lte("expires_at", now)
    .limit(limit);
  // 表还没建：这不是错误，只是这个能力还没启用
  if (error) return { skipped: true, reason: error.message };
  if (!rows || rows.length === 0) return { scanned: 0, removed: 0 };

  const keys = rows.map((row) => row.blob_key).filter(Boolean);
  if (keys.length === 0) return { scanned: rows.length, removed: 0 };
  const { data: refs, error: refError } = await db
    .from("transfers")
    .select("blob_key")
    .in("blob_key", keys);
  // 查不出引用就一条都不删：宁可留着垃圾，也不能删掉还有人在用的字节
  if (refError) return { skipped: true, reason: refError.message };

  const alive = new Set((refs || []).map((row) => row.blob_key));
  const targets = rows.filter((row) => row.blob_key && !alive.has(row.blob_key));
  if (targets.length === 0) return { scanned: rows.length, removed: 0 };

  // 对象删除每条一次独立调用，合并不了，只能并发；
  // 删成功的 id 攒起来一次删行，而不是每条一条 delete 语句。
  const gone = [];
  await forEachLimit(targets, DELETE_CONCURRENCY, async (row) => {
    try {
      await store.delete(row.blob_key);
      gone.push(row.id);
    } catch {
      /* 对象删不掉就把行留着，下一轮再试：先删行会让对象失去索引 */
    }
  });
  if (gone.length === 0) return { scanned: rows.length, removed: 0 };

  const { error: dropError } = await db.from("files").delete().in("id", gone);
  if (dropError) return { scanned: rows.length, removed: 0, reason: dropError.message };
  return { scanned: rows.length, removed: gone.length };
}
