import { randomUUID } from "node:crypto";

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
 */
export async function sweepOrphanFiles(db, store, limit = 100) {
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
  let removed = 0;
  for (const row of rows) {
    if (alive.has(row.blob_key)) continue;
    try {
      await store.delete(row.blob_key);
      await db.from("files").delete().eq("id", row.id);
      removed += 1;
    } catch {
      /* 下一轮再试 */
    }
  }
  return { scanned: rows.length, removed };
}
