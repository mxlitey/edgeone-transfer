import { rpcValue, isMissingFunction } from "./db.js";

/**
 * 一条记录"此刻能不能下载"——库函数 `transfer_usable` 在 JS 侧的镜像。
 *
 * 权威定义在库里（统计、后台筛选、扣次闸门都调它）。但有些地方只拿到一行数据、
 * 发不出一次 rpc：下载页要回 `downloadable`，后台徽章要判断"可用/已用完"。
 * 这些地方如果各写一遍三个条件，就会重演"统计说 0、界面说可用"的老问题——
 * 所以 JS 侧也只留这一份。
 */
export function isUsable(row) {
  return (
    row.status === "ready" &&
    new Date(row.expires_at).getTime() > Date.now() &&
    Number(row.download_count) < Number(row.max_downloads)
  );
}

// 管理端与 v1 API 共用的查询层：两处返回结构必须一致，
// 否则同一个文件在后台和 API 里"过期时间"、"剩余次数"口径会对不上。
//
// 返回字段用白名单：`findTransfer` 是 `select("*")`，一旦有人图省事把整行
// 交给 toPublicRow，`uploader_ip`、`note`、`blob_key`、`file_id` 就会顺着
// 匿名可调的 MCP `get_transfer` 一起漏出去（拿到分享链接的人就拿到了上传者 IP）。
// 白名单还有一个好处：以后表里加列，默认不会自动出现在公开响应里。
const PUBLIC_FIELDS = [
  "id",
  "code",
  "file_name",
  "content_type",
  "size_bytes",
  "status",
  "max_downloads",
  "download_count",
  "expires_at",
  "created_at",
  "last_download_at",
];

// passcode（明文）默认不返回：这个函数同时被匿名可调的 MCP 工具复用，
// 把提取码塞进公共返回体等于把门槛拆了。只有管理后台显式要才给。
export function toPublicRow(row, { withPasscode = false } = {}) {
  const out = {};
  for (const key of PUBLIC_FIELDS) {
    if (row[key] !== undefined) out[key] = row[key];
  }
  return {
    ...out,
    hasPasscode: Boolean(row.passcode_hash),
    ...(withPasscode ? { passcode: row.passcode_plain || "" } : {}),
    remainingDownloads: Math.max(0, row.max_downloads - row.download_count),
    expired: new Date(row.expires_at).getTime() <= Date.now(),
    usable: isUsable(row),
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

/**
 * 按短码取一行"只含公开字段"的记录，服务匿名可调的 MCP `get_transfer`。
 *
 * 不用 `findTransfer` + 事后裁剪：`select("*")` 会把 `uploader_ip`、`note`、
 * `blob_key` 一起从库里搬进进程，靠下游记得剥掉太脆。只有删除路径需要 `blob_key`，
 * 它单独走 findTransfer。
 */
export async function findTransferPublic(db, code) {
  const { data, error } = await db
    .from("transfers")
    .select([...PUBLIC_FIELDS, "passcode_hash"].join(","))
    .eq("code", code)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data || null;
}
