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

// 关键词搜索单条查询的扫描上限。临时中转的记录只活 24 小时，量级远小于这个数；
// 真到了要全表模糊搜的程度，该上 SQL 函数而不是在这里硬撑。
const SEARCH_SCAN = 300;

// 一次翻页只取当前页（range），不再把整张表拉进函数再切片。
// 总数与当前页并行发出：两条请求各走一条连接，总耗时取决于慢的那条，而不是相加。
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

  const [rows, total] = await Promise.all([
    fetchPage(db, { status, keyword, from, pageSize }),
    fetchTotal(db, { status, keyword }),
  ]);

  return { items: rows.map(mapRow), total, page, pageSize };
}

async function fetchPage(db, { status, keyword, from, pageSize }) {
  if (!keyword) {
    let query = db.from("transfers").select("*").neq("status", "deleted");
    if (status) query = query.eq("status", status);

    const { data, error } = await query
      .order("created_at", { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    return data || [];
  }

  // 客户端没有 or()（调用直接抛 "query.or is not a function"），
  // 所以按文件名和按短码拆成两条 ilike 查询，再在内存里合并去重、排序分页。
  const base = () => {
    let query = db.from("transfers").select("*").neq("status", "deleted");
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

  return rows.slice(from, from + pageSize);
}

// 总数只回一个整数（transfer_count 函数）。迁移没执行时退回"只查 id 再数长度"：
// 多传一点数据，但至少分页器不会显示 0。
async function fetchTotal(db, { status, keyword }) {
  const { data, error } = await db.rpc("transfer_count", {
    p_status: status || "",
    p_q: keyword || "",
  });
  if (!error) {
    const value = Array.isArray(data) ? data[0] : data;
    if (typeof value === "number") return value;
  }

  if (!keyword) {
    let query = db.from("transfers").select("id").neq("status", "deleted");
    if (status) query = query.eq("status", status);
    const { data: rows } = await query;
    return Array.isArray(rows) ? rows.length : 0;
  }

  const base = () => {
    let query = db.from("transfers").select("id").neq("status", "deleted");
    if (status) query = query.eq("status", status);
    return query;
  };
  const [byName, byCode] = await Promise.all([
    base().ilike("file_name", `%${keyword}%`).limit(SEARCH_SCAN),
    base().ilike("code", `%${keyword}%`).limit(SEARCH_SCAN),
  ]);
  const merged = new Set();
  for (const row of [...(byName.data || []), ...(byCode.data || [])]) merged.add(row.id);
  return merged.size;
}

export async function findTransfer(db, code) {
  const { data, error } = await db.from("transfers").select("*").eq("code", code).maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}
