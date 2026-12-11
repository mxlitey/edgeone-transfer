import { rpcValue, isMissingFunction } from "./db.js";
import { getBlobStore } from "./blob.js";
import { sweepOrphanFiles } from "./files.js";
import { DELETE_CONCURRENCY, forEachLimit } from "./concurrency.js";

// 每轮处理的条数，避免单次函数执行被大批量删除拖过 maxDuration
const BATCH = 300;
const KEY_PAGE = 1000;
const MAX_PAGES = 50;

/**
 * 删除一条中转记录及其对象。
 *
 * 顺序是"对象优先、记录兜底"：只有 store.delete 成功，才允许删记录。
 * 反过来（先删记录、忽略对象删除失败）会制造无索引的孤儿对象——
 * 而所有清理逻辑都是按记录扫描的，这类对象再也没有被发现的机会。
 *
 * 内容去重之后，同一个 blob_key 可能被多条记录共用（秒传出来的记录都指同一份字节），
 * 所以删对象之前必须先确认没有别的记录还在引用它，否则等于把别人手里的链接删成死链。
 *
 * 为什么压不到一次往返：查引用、删对象、删记录必须按这个顺序进行，而删对象是
 * 对象存储的事，数据库没法插在中间。所以拆成两个库函数，中间夹一次 Blob 删除——
 * 原本的四次往返（查引用、删对象、删记录、清文件行）变成两次。
 */
export async function removeTransfer(db, store, row) {
  if (!row?.id) return { removed: false, reason: "缺少记录 ID" };

  let shared = false;

  if (row.blob_key) {
    const { data, error } = await db.rpc("transfer_shared", {
      p_blob_key: row.blob_key,
      p_exclude_id: row.id,
    });
    // 查不出引用关系时宁可留着对象：留一份垃圾只是占点空间，删错了就是数据丢失
    if (error) {
      if (isMissingFunction(error)) return { removed: false, reason: "数据库函数缺失" };
      return { removed: false, reason: `引用检查失败：${error.message}` };
    }
    shared = Boolean(rpcValue(data));

    if (!shared) {
      try {
        // SDK 语义：key 不存在时不报错，因此这里抛错基本只有网络/权限问题
        await store.delete(row.blob_key);
      } catch (error) {
        return { removed: false, reason: error?.message || "对象删除失败" };
      }
    }
  }

  // 删记录 + 最后一个引用消失时清掉文件信息行（对象已在上面删过了）
  const { data, error } = await db.rpc("drop_transfer", {
    p_id: row.id,
    p_blob_key: row.blob_key || null,
  });
  if (error) {
    if (isMissingFunction(error)) return { removed: false, reason: "数据库函数缺失" };
    return { removed: false, reason: error.message };
  }

  const result = rpcValue(data);
  return { removed: Boolean(result?.ok), shared: Boolean(result?.shared ?? shared) };
}

/** 清理已过期（expires_at 已过）的记录 */
export async function sweepExpired(db, store, limit = BATCH) {
  const { data } = await db
    .from("transfers")
    .select("id, blob_key")
    .lte("expires_at", new Date().toISOString())
    .neq("status", "deleted")
    .limit(limit);

  return removeTransfers(db, store, data || []);
}

/**
 * 清理"上传了但没确认"的僵尸记录。
 * 阈值取上传窗口（默认 20 分钟）而非小时级：预签名 URL 早已失效，
 * 这类记录对应的对象即使存在也不可能再被任何人下载。
 */
export async function sweepPending(db, store, pendingTtlSeconds, limit = BATCH) {
  const before = new Date(Date.now() - pendingTtlSeconds * 1000).toISOString();
  const { data } = await db
    .from("transfers")
    .select("id, blob_key")
    .eq("status", "pending")
    .lt("created_at", before)
    .limit(limit);

  return removeTransfers(db, store, data || []);
}

/**
 * 批量删除一批记录及其对象。
 *
 * 相比逐条 removeTransfer，把"每条查一次引用"和"每条删一次记录"合并成两次 RPC：
 * 3N 次网络调用降到 N+2 次。对象删除本身没法合并（SDK 只接受单个 key），
 * 但它彼此独立，所以用有界并发跑——那一半耗时才是 cron 超时的主因。
 *
 * 不变式一个字都没放松：
 *   对象优先、记录兜底 —— 对象删失败的记录必须留着，否则对象失去索引、永远回收不到；
 *   共享字节只删记录 —— 同批记录彼此不算引用，但批外仍在引用的绝不能删对象。
 */
export async function removeTransfers(db, store, rows) {
  const list = (rows || []).filter((row) => row && row.id);
  const result = { scanned: list.length, removed: 0, files: 0, shared: 0, failed: [] };
  if (list.length === 0) return result;

  const ids = list.map((row) => row.id);
  const keys = [...new Set(list.map((row) => row.blob_key).filter(Boolean))];

  let sharedKeys = new Set();
  if (keys.length > 0) {
    const { data, error } = await db.rpc("transfer_shared_many", {
      p_blob_keys: keys,
      p_exclude_ids: ids,
    });
    if (error) {
      if (isMissingFunction(error)) return { ...result, missing: true };
      // 引用查不清就一条都不删：留垃圾只是占空间，删错了是数据丢失
      result.failed = list.map((row) => ({
        id: row.id,
        reason: `引用检查失败：${error.message}`,
      }));
      return result;
    }
    // PostgREST 对 `returns text[]` 是**展开成多行**返回的（["k1","k2"]），
    // 不是 [["k1","k2"]]。所以这里不能用 rpcValue —— 那会取到 data[0]，
    // 也就是第一个字符串本身，Array.isArray 判假后 sharedKeys 永远是空集，
    // 于是"别人的字节"被当成无人共用而删掉，链接变死链。
    // 两种形态都兼容，宁可多写一行也不依赖上游序列化细节。
    const rows_ = Array.isArray(data) ? data : [data];
    sharedKeys = new Set(
      rows_
        .flatMap((entry) => (Array.isArray(entry) ? entry : [entry]))
        .filter((entry) => typeof entry === "string" && entry),
    );
  }
  result.shared = sharedKeys.size;

  // 没有 key 的记录、以及字节仍被批外记录共用的，只删记录不碰对象。
  // 剩下的按 key 分组：同批里秒传出来的多条记录指向同一个 blob_key，
  // 只能删一次对象——按记录遍历会重复删同一个 key，第二次要么白跑一次调用，
  // 要么在严格实现下报错、把这条记录误判为失败而留在库里。
  const byKey = new Map();
  const removable = [];
  for (const row of list) {
    if (!row.blob_key || sharedKeys.has(row.blob_key)) {
      removable.push(row.id);
      continue;
    }
    const bucket = byKey.get(row.blob_key);
    if (bucket) bucket.push(row.id);
    else byKey.set(row.blob_key, [row.id]);
  }

  await forEachLimit([...byKey.entries()], DELETE_CONCURRENCY, async ([key, rowIds]) => {
    try {
      await store.delete(key);
      removable.push(...rowIds);
    } catch (error) {
      // 字节没删掉，这些记录一条都不能删：删了就成无索引孤儿
      for (const id of rowIds) {
        result.failed.push({ id, reason: error?.message || "对象删除失败" });
      }
    }
  });

  if (removable.length === 0) return result;

  const dropped = await db.rpc("drop_transfers", {
    p_ids: removable,
    p_blob_keys: keys,
  });
  if (dropped.error) {
    if (isMissingFunction(dropped.error)) return { ...result, missing: true };
    result.failed.push({ id: null, reason: `记录删除失败：${dropped.error.message}` });
    return result;
  }

  const value = rpcValue(dropped.data);
  result.removed = Number(value?.removed) || 0;
  result.files = Number(value?.files) || 0;
  return result;
}

async function collectActiveKeys(db) {
  const keys = new Set();
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * KEY_PAGE;
    const { data, error } = await db
      .from("transfers")
      .select("blob_key")
      .range(from, from + KEY_PAGE - 1);
    if (error) throw new Error(`读取索引失败：${error.message}`);
    const rows = data || [];
    for (const row of rows) {
      if (row.blob_key) keys.add(row.blob_key);
    }
    if (rows.length < KEY_PAGE) break;
  }
  return keys;
}

/**
 * 孤儿对账：直接遍历对象存储，删掉那些在数据库中找不到任何引用的对象。
 *
 * 这是唯一能把"历史遗留孤儿"清掉的路径——按记录扫描永远看不见它们。
 * store.list() 支持 prefix + 手动分页，所以不需要把整个命名空间读进内存。
 */
export async function sweepOrphans(db, store, { prefix = "files/", maxPages = 20 } = {}) {
  let active;
  try {
    active = await collectActiveKeys(db);
  } catch (error) {
    // 索引读不出来时绝不能删任何对象：空集合会被当成"全部是孤儿"
    return { skipped: true, reason: error.message, deleted: 0 };
  }
  if (active.size === 0) {
    return { skipped: true, reason: "索引为空，跳过对账以防误删", deleted: 0 };
  }

  let deleted = 0;
  let cursor;
  let scanned = 0;
  const failed = [];

  for (let page = 0; page < maxPages; page += 1) {
    const result = await store.list({ prefix, paginate: false, cursor });
    const blobs = result?.blobs || [];
    scanned += blobs.length;

    // 孤儿之间互不相关，同样按批并发删；串行时单页就该吃掉小半预算
    const targets = blobs.filter((blob) => !active.has(blob.key));
    await forEachLimit(targets, DELETE_CONCURRENCY, async (blob) => {
      try {
        await store.delete(blob.key);
        deleted += 1;
      } catch (error) {
        failed.push({ key: blob.key, reason: error?.message || "删除失败" });
      }
    });

    cursor = result?.cursor;
    if (!cursor || blobs.length === 0) break;
  }

  return { skipped: false, scanned, deleted, failed, activeKeys: active.size };
}

/** 一次性把三类回收跑完，供 cron 调用 */
export async function runFullSweep(db, store, pendingTtlSeconds) {
  const expired = await sweepExpired(db, store);
  const pending = await sweepPending(db, store, pendingTtlSeconds);
  // 记录清完之后再对账文件行：没有引用者、且过了保留期的文件才删
  const files = await sweepOrphanFiles(db, store);
  const orphans = await sweepOrphans(db, store);

  return {
    expired,
    pending,
    files,
    orphans,
    // 批量函数没建时上面两条一条都没删。这必须往上抛：
    // 悄悄返回 ok 会让"清理整体失效"看起来像"今天没有过期记录"。
    missing: Boolean(expired.missing || pending.missing),
    removed: expired.removed + pending.removed,
    freedObjects:
      expired.removed + pending.removed + (files.removed || 0) + (orphans.deleted || 0),
  };
}

export function makeStore(env) {
  return getBlobStore(env);
}
