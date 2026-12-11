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

// 关键词搜索两条查询各自的上限。临时中转的记录只活 24 小时，量级远小于这个数；
// 真到了要全表模糊搜的程度，该上 SQL 函数而不是在这里硬撑。
const SEARCH_SCAN = 300;

export async function listTransfers(
  db,
  { page = 1, pageSize = 10, status = "", q = "", withPasscode = false } = {},
) {
  const mapRow = (row) => toPublicRow(row, { withPasscode });
  const keyword = String(q || "")
    .replace(/[,()"\\%_]/g, " ")
    .trim()
    .slice(0, 100);

  const from = (page - 1) * pageSize;

  if (!keyword) {
    // select 的 count 选项这个客户端不认（返回的 total 恒为 0），
    // 所以这里也走"取全量再切页"。记录只活 24 小时，量级可控。
    let query = db.from("transfers").select("*");
    if (status) query = query.eq("status", status);

    const { data, error } = await query.order("created_at", { ascending: false });
    if (error) throw new Error(error.message);

    const rows = data || [];
    return {
      items: rows.slice(from, from + pageSize).map(mapRow),
      total: rows.length,
      page,
      pageSize,
    };
  }

  // data api 客户端没有 or()（调用直接抛 "query.or is not a function"），
  // 所以按文件名和按短码拆成两条 ilike 查询，再在内存里合并去重、排序分页。
  const base = () => {
    let query = db.from("transfers").select("*");
    if (status) query = query.eq("status", status);
    return query;
  };

  const [byName, byCode] = await Promise.all([
    base().ilike("file_name", `%${keyword}%`).limit(SEARCH_SCAN),
    base().ilike("code", `%${keyword}%`).limit(SEARCH_SCAN),
  ]);

  const error = byName.error || byCode.error;
  if (error) throw new Error(error.message);

  const merged = new Map();
  for (const row of [...(byName.data || []), ...(byCode.data || [])]) merged.set(row.id, row);
  const rows = [...merged.values()].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
  );

  return {
    items: rows.slice(from, from + pageSize).map(mapRow),
    total: rows.length,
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
