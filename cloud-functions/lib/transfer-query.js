import { rpcValue, isMissingFunction } from "./db.js";

// 管理端与 v1 API 共用的查询层：两处返回结构必须一致，
// 否则同一个文件在后台和 API 里"过期时间"、"剩余次数"口径会对不上。
//
// passcode（明文）默认不返回：这个函数同时被匿名可调的 MCP 工具复用，
// 把提取码塞进公共返回体等于把门槛拆了。只有管理后台显式要才给。
export function toPublicRow(row, { withPasscode = false } = {}) {
  const { passcode_hash: passcodeHash, passcode_plain: passcodePlain, ...rest } = row;
  return {
    ...rest,
    hasPasscode: Boolean(passcodeHash),
    ...(withPasscode ? { passcode: passcodePlain || "" } : {}),
    remainingDownloads: Math.max(0, row.max_downloads - row.download_count),
    expired: new Date(row.expires_at).getTime() <= Date.now(),
  };
}

/**
 * 后台列表：当页 + 总数 + 统计，由 `admin_transfers_page` 一次往返给全。
 *
 * 之前这里是三条请求（当页、总数、统计）叠两层并行，而且客户端没有 or()，
 * 关键词搜索得拆成两条 ilike 再在内存里合并去重、排序、切片——分页与总数
 * 还可能对不上。搬进 SQL 后 or 是免费的，总数和当页共用同一个 where 条件。
 */
export async function listTransfers(
  db,
  { page = 1, pageSize = 10, status = "", q = "", withPasscode = false } = {},
) {
  const keyword = String(q || "")
    .replace(/[,()"\\%_]/g, " ")
    .trim()
    .slice(0, 100);

  const { data, error } = await db.rpc("admin_transfers_page", {
    p_page: Math.max(1, Math.floor(page)),
    p_page_size: Math.min(50, Math.max(1, Math.floor(pageSize))),
    p_status: status || "",
    p_q: keyword,
  });

  if (error) {
    // 保留错误码，让调用方能区分"函数没装"和"库真的出错"
    const wrapped = new Error(error.message);
    wrapped.code = error.code;
    wrapped.missing = isMissingFunction(error);
    throw wrapped;
  }

  const payload = rpcValue(data);
  if (!payload) throw new Error("列表查询未返回结果");

  const items = Array.isArray(payload.items) ? payload.items : [];
  return {
    items: items.map((row) => toPublicRow(row, { withPasscode })),
    total: Number(payload.total) || 0,
    page: Number(payload.page) || page,
    pageSize: Number(payload.pageSize) || pageSize,
    stats: payload.stats || null,
  };
}

export async function findTransfer(db, code) {
  const { data, error } = await db.from("transfers").select("*").eq("code", code).maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}
