-- schema.sql 第 4/8 段 · 共 23552 字符 · 源文件指纹 c808dfa58b4f
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



-- ============================================================
-- 后台列表总数：只回一个整数，不把整张表拉进函数
-- 关键词同时匹配文件名与短码（SQL 里能用 or，应用侧的 or() 不可用）。
-- ============================================================
create or replace function public.transfer_count(
  p_status text default '',
  p_q text default ''
)
returns integer
language sql
security definer
as $$
  select count(*)::integer
    from public.transfers t
   where t.status <> 'deleted'
     and (
       p_status is null or p_status = ''
       -- 可用 / 不可用是一对互补分区：两者合起来正好等于"全部"，数字可对账。
       or (p_status = 'ready'
           and public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads))
       or (p_status = 'unusable'
           and not public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads))
       -- 其余取值仍按列值匹配，保留给 MCP 这类直接要 pending / disabled 的调用方
       or (p_status not in ('ready', 'unusable') and t.status = p_status)
     )
     and (p_q is null or p_q = '' or t.file_name ilike '%' || p_q || '%' or t.code ilike '%' || p_q || '%');
$$;

-- ============================================================
-- 退款通道已取消：扣次必须发生在返回流之前（并发下只能"先扣"），
-- 既然先扣就无法做到"没送完就不算"，于是不再退：中断也算一次。
-- 这里保留 drop 是为了把已部署过的库清干净——否则线上会留下一个
-- 没人调用的写路径，日后有人手滑调它就会把 download_count 减成负数。
-- ============================================================
drop function if exists public.refund_download(text);

-- ============================================================
-- 管理页统计
-- files 是 Blob 里的真实文件数（内容去重后），total 是分享条数——
-- 同一份内容分享三次：files 计 1，total 计 3，占用空间也只算一份。
-- ============================================================
create or replace function public.transfer_stats()
returns json
language sql
security definer
as $$
  select json_build_object(
    'files',   (select count(*) from public.files),
    'total',   (select count(*) from public.transfers where status <> 'deleted'),
    -- 可用判定统一走 transfer_usable，不要再在这里内联一份——
    -- 统计与筛选描述的是同一件事，分散定义迟早发散。
    'ready',   (select count(*) from public.transfers t
                 where public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads)),
    'pending', (select count(*) from public.transfers where status = 'pending'),
    'expired', (select count(*) from public.transfers
                 where expires_at <= now() and status <> 'deleted'),
    'bytes',   (select coalesce(sum(size_bytes), 0) from public.files)
  );
$$;