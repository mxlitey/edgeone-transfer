import { randomUUID } from "node:crypto";

// 一个 Blob 一行：文件本身的元信息（内容指纹、类型、大小、上传时间、保留期限）。
// 分享记录只引用它，不再各自复制一份"这个文件长什么样"。
//
// 线上可能还没执行 db/migrate-*.sql（没有 files 表 / file_id 列），
// 所以这里的读写失败一律按"这个能力不存在"处理，由调用方退回旧路径——
// 一次迁移没跑不该让整个上传功能挂掉。

export function newBlobKey() {
  return `files/${randomUUID()}`;
}

/** 内容指纹与大小都一致才算同一份文件；表不存在时返回 null（视为未命中） */
export async function findReusableFile(db, contentHash, sizeBytes) {
  if (!contentHash) return null;
  const { data, error } = await db
    .from("files")
    .select("*")
    .eq("content_hash", contentHash)
    .eq("size_bytes", sizeBytes)
    .gt("expires_at", new Date().toISOString())
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return data[0];
}

/**
 * 文件元数据表的总量：真实文件数与占用字节。
 * 线上统计函数可能是旧版（没有 files 字段），后台就靠这里兜底，
 * 不必为了一个计数再让用户去控制台执行一遍 SQL。
 * 表不存在时返回 null，调用方继续用旧口径。
 */
export async function fileTotals(db) {
  const { data, error } = await db.from("files").select("size_bytes");
  if (error || !Array.isArray(data)) return null;
  let bytes = 0;
  for (const row of data) bytes += Number(row.size_bytes) || 0;
  return { files: data.length, bytes };
}

/** 登记一个新文件；表不存在时返回 null，调用方据此走旧的双表合一逻辑 */
export async function createFile(db, { blobKey, contentHash, contentType, sizeBytes, expiresAt, ip }) {
  const row = {
    blob_key: blobKey,
    content_hash: contentHash || null,
    content_type: contentType,
    size_bytes: sizeBytes,
    expires_at: expiresAt,
    uploader_ip: ip || null,
  };

  // 分两步写：先插入，再按唯一键读回。
  // 不依赖"insert 顺带返回代表行"这种链式能力——这个 client 不一定实现。
  const { error } = await db.from("files").insert(row);
  if (error) {
    // 并发下两个请求可能同时判定"未命中"再同时插入，唯一索引会挡住后一个：
    // 此时对方那一行已经存在，直接拿来用即可。
    if (/duplicate|unique/i.test(error.message || "")) {
      return findReusableFile(db, contentHash, sizeBytes);
    }
    return null;
  }

  const { data } = await db.from("files").select("*").eq("blob_key", blobKey).maybeSingle();
  return data || null;
}

/**
 * 把文件的保留期限往后推。
 * 一个 Blob 被多条分享共用时，它得活到最后一条分享结束——
 * 否则短链接还挂着，字节已经没了。
 */
export async function touchFileExpiry(db, fileId, expiresAt) {
  if (!fileId || !expiresAt) return;
  try {
    const { data } = await db.from("files").select("expires_at").eq("id", fileId).maybeSingle();
    if (!data) return;
    if (new Date(data.expires_at).getTime() >= new Date(expiresAt).getTime()) return;
    await db.from("files").update({ expires_at: expiresAt }).eq("id", fileId);
  } catch {
    /* 推期限失败不影响这次请求：下一次 cron 对账会按引用关系兜住 */
  }
}

/** 删掉文件信息行；对象本体的删除由调用方在确认无引用后处理 */
export async function dropFileRow(db, blobKey) {
  if (!blobKey) return;
  try {
    await db.from("files").delete().eq("blob_key", blobKey);
  } catch {
    /* 留给 cron 对账 */
  }
}

/**
 * 回收"没人引用且已过保留期"的文件行及其对象。
 *
 * 为什么要过保留期这道闸：init 里是"先建 files 行、再建 transfers 行"，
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
