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

/**
 * 清理已过期（expires_at 已过）的分享记录。
 *
 * 只删记录，不碰字节：一份字节可能被多条记录共用（秒传），
 * "记录到期"不等于"字节无人使用"。字节的生死只跟着 files.expires_at 走，
 * 它在上传、确认两处会被推到所有引用者里最晚的那个时间（"延期一天"去掉后
 * 没有第三个入口），真正的回收交给 runFullSweep 里的孤儿对账——那里才需要
 * 看引用关系。
 */
export async function sweepExpired(db, store, limit = BATCH) {
  const { data, error } = await db.rpc("expire_transfers", { p_limit: limit });
  if (error) {
    if (isMissingFunction(error)) return { scanned: 0, removed: 0, missing: true };
    return { scanned: 0, removed: 0, reason: error.message };
  }
  const removed = Number(rpcValue(data)) || 0;
  return { scanned: removed, removed };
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
 * 找出"这批待删记录之外还有人引用"的 key。
 *
 * 只查 `transfers`：`files.blob_key` 唯一，一份字节最多一行 files，
 * 而它正是这批记录引用的那一行——批内记录全删之后它就是无引用状态，
 * 交给 `drop_transfers` 顺带清掉即可。
 *
 * 一次 `in` 查一批而不是逐 key 调 `transfer_shared`：僵尸回收是 300 条一批，
 * 逐条一次 RPC 会把一轮清理拖成几百次往返。
 *
 * 返回 null 表示"查不出来"，调用方必须据此整批放弃删除。
 */
async function keysUsedByOutsiders(db, byKey) {
  const keys = [...byKey.keys()];
  if (keys.length === 0) return new Set();

  const alive = new Set();
  const CHUNK = 100;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const slice = keys.slice(i, i + CHUNK);
    const { data, error } = await db.from("transfers").select("id, blob_key").in("blob_key", slice);
    if (error) {
      console.error(`[gc] 引用检查失败：${error.message}`);
      return null;
    }
    for (const row of data || []) {
      const mine = byKey.get(row.blob_key);
      // 批内的 id 不算"外人"；其余任何一条都意味着字节还在被人用
      if (!mine || !mine.includes(row.id)) alive.add(row.blob_key);
    }
  }
  return alive;
}

/**
 * 批量删除一批记录及其对象。
 *
 * 服务 pending 场景（取消上传、僵尸回收）。但"这种记录的 blob_key 一定独占"
 * 这个前提**不成立**：同内容在第一次上传还没 confirm 时再传一次，
 * `begin_upload` 的 unique_violation 分支会读回已存在的 files 行，再用它的
 * blob_key 插一条 pending 记录（v_dedup 为 false）。于是 A 已经 ready 的字节
 * 与 B 的半路记录共用一个 key —— B 放弃后如果这里直接 store.delete，
 * 删掉的是 A 的文件。这不是回收垃圾，是数据丢失。
 *
 * 所以删对象前必须先问一句"这批记录之外还有谁在用这个 key"：有就只删记录、
 * 字节留下（files 行由 drop_transfers 按引用关系顺带判断）。
 * 这类"被外人引用"的 key 只可能是秒传并发窗口里的少数几条，多一次批量查询
 * 换来的是"不会把活文件删掉"，很划算。
 *
 * 已就绪的过期记录不走这里——它们只删记录，字节由 files.expires_at 管。
 *
 * 不变式：对象优先、记录兜底。对象删失败的记录必须留着，
 * 否则对象失去索引，再也没有扫到它的机会。
 */
export async function removeTransfers(db, store, rows) {
  const list = (rows || []).filter((row) => row && row.id);
  const result = { scanned: list.length, removed: 0, files: 0, failed: [] };
  if (list.length === 0) return result;

  const keys = [...new Set(list.map((row) => row.blob_key).filter(Boolean))];

  // 按 key 分组：同一条字节只删一次。按记录遍历会重复删同一个 key，
  // 第二次要么白跑一次调用，要么在严格实现下报错、把记录误判为失败留在库里。
  const byKey = new Map();
  const removable = [];
  for (const row of list) {
    if (!row.blob_key) {
      removable.push(row.id);
      continue;
    }
    const bucket = byKey.get(row.blob_key);
    if (bucket) bucket.push(row.id);
    else byKey.set(row.blob_key, [row.id]);
  }

  // 查不出来就整批不动：留一份垃圾只是占点空间，删错了不可恢复
  const foreign = await keysUsedByOutsiders(db, byKey);
  if (foreign === null) {
    for (const row of list) result.failed.push({ id: row.id, reason: "引用检查失败" });
    return result;
  }

  await forEachLimit([...byKey.entries()], DELETE_CONCURRENCY, async ([key, rowIds]) => {
    // 还有别的记录在用这份字节：只删记录，对象与 files 行都留下
    if (foreign.has(key)) {
      removable.push(...rowIds);
      return;
    }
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

/**
 * 把库里所有"在用的 blob_key"读成一个集合。
 *
 * 返回 `{ keys, truncated }` 而不是直接返回 Set —— 这一层必须把"没读完"这件事
 * 说出去。原来只返回集合，跑满 MAX_PAGES 就静静退出，调用方拿到的是个子集，
 * 却当全集用；超过 5 万条记录之后，剩下的 key 会被逐个判成孤儿删掉（活文件丢）。
 *
 * 分页必须带 order by：`.range()` 不带排序时返回顺序没有保证，两次请求之间
 * 只要有插入/删除，前后页就会重叠或漏行。
 */
async function collectActiveKeys(db) {
  const keys = new Set();
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * KEY_PAGE;
    const { data, error } = await db
      .from("transfers")
      .select("blob_key")
      .order("id", { ascending: true })
      .range(from, from + KEY_PAGE - 1);
    if (error) throw new Error(`读取索引失败：${error.message}`);
    const rows = data || [];
    for (const row of rows) {
      if (row.blob_key) keys.add(row.blob_key);
    }
    if (rows.length < KEY_PAGE) return { keys, truncated: false };
  }
  // 最后一页正好填满 = 后面还有数据，但我们不读了
  return { keys, truncated: true };
}

/**
 * 把候选 key 再回查一次库里是否仍被引用。
 *
 * `collectActiveKeys` 的快照与真正删除之间有几十秒（前面还要跑三四个 sweep），
 * 这段时间里新上传的文件已经进库、但不在快照里 —— 它们会被当成孤儿删掉。
 * 删之前对"即将被删的那批 key"再问一次库，把窗口从几十秒压到毫秒。
 *
 * 两表都要查：`transfers` 是引用者，`files` 是尚未被引用的新登记行
 * （上传是"先建 files 行、再建 transfers 行"，中间那一瞬只有 files 有 key）。
 */
async function stillReferenced(db, keys) {
  const alive = new Set();
  // 每批 100 个：URL 长度可控，也避免一次 in(...) 太宽
  const CHUNK = 100;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const slice = keys.slice(i, i + CHUNK);
    const [transfers, files] = await Promise.all([
      db.from("transfers").select("blob_key").in("blob_key", slice),
      db.from("files").select("blob_key").in("blob_key", slice),
    ]);
    // 查不出来就当"还活着"：留一份垃圾只占空间，删错了就是数据丢失
    if (transfers.error || files.error) throw new Error("复核引用关系失败");
    for (const row of transfers.data || []) if (row.blob_key) alive.add(row.blob_key);
    for (const row of files.data || []) if (row.blob_key) alive.add(row.blob_key);
  }
  return alive;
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
  if (active.truncated) {
    // 读到的只是前 N 条，后面的 key 会被误判成孤儿 —— 这一轮干脆不删
    return {
      skipped: true,
      reason: `在用的 key 超过 ${MAX_PAGES * KEY_PAGE} 条，本轮跳过以免误删`,
      deleted: 0,
    };
  }
  if (active.keys.size === 0) {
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

    const candidates = blobs.filter((blob) => !active.keys.has(blob.key));
    if (candidates.length > 0) {
      // 删除前再问一次库：快照之后新登记的文件不能删
      let alive;
      try {
        alive = await stillReferenced(
          db,
          candidates.map((blob) => blob.key),
        );
      } catch (error) {
        // 复核不了就整页跳过，下一轮再说
        failed.push({ key: null, reason: error.message });
        cursor = result?.cursor;
        if (!cursor || blobs.length === 0) break;
        continue;
      }

      // 孤儿之间互不相关，按批并发删；串行时单页就该吃掉小半预算
      const targets = candidates.filter((blob) => !alive.has(blob.key));
      await forEachLimit(targets, DELETE_CONCURRENCY, async (blob) => {
        try {
          await store.delete(blob.key);
          deleted += 1;
        } catch (error) {
          failed.push({ key: blob.key, reason: error?.message || "删除失败" });
        }
      });
    }

    cursor = result?.cursor;
    if (!cursor || blobs.length === 0) break;
  }

  return { skipped: false, scanned, deleted, failed, activeKeys: active.keys.size };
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
    // 跳过 ≠ 干净：files 行数读不出、索引为空、对账被截断时上面两条都是没跑完，
    // 但 ok 仍然是 true。单列一个字段，免得"今天删了 0 条"被当成"今天没有垃圾"。
    incomplete: Boolean(files.skipped || orphans.skipped),
    removed: expired.removed + pending.removed,
    // 这轮一共少了多少"样"东西：记录 + 文件行 + 孤儿对象。
    // 三者单位不同，别拿来当"释放了多少字节"用；要看分类就各自看上面的 removed / deleted。
    cleaned:
      expired.removed + pending.removed + (files.removed || 0) + (orphans.deleted || 0),
  };
}
