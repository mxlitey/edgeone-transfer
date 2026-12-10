// 管理端与 v1 API 共用的查询层：两处返回结构必须一致，
// 否则同一个文件在后台和 API 里"过期时间"、"剩余次数"口径会对不上。
export function toPublicRow(row) {
  const { passcode_hash: passcodeHash, ...rest } = row;
  return {
    ...rest,
    hasPasscode: Boolean(passcodeHash),
    remainingDownloads: Math.max(0, row.max_downloads - row.download_count),
    expired: new Date(row.expires_at).getTime() <= Date.now(),
  };
}

export async function listTransfers(db, { page = 1, pageSize = 10, status = "", q = "" } = {}) {
  const keyword = String(q || "")
    .replace(/[,()"\\%_]/g, " ")
    .trim()
    .slice(0, 100);

  let query = db.from("transfers").select("*", { count: "exact" });
  if (keyword) {
    query = query.or(`file_name.ilike.%${keyword}%,code.eq.${keyword}`);
  }
  if (status) query = query.eq("status", status);

  const from = (page - 1) * pageSize;
  const { data, count, error } = await query
    .order("created_at", { ascending: false })
    .range(from, from + pageSize - 1);
  if (error) throw new Error(error.message);

  return {
    items: (data || []).map(toPublicRow),
    total: count ?? 0,
    page,
    pageSize,
  };
}

export async function findTransfer(db, code) {
  const { data, error } = await db
    .from("transfers")
    .select("*")
    .eq("code", code)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}
