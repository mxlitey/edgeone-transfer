-- schema.sql 第 4/7 段 · 共 21833 字符 · 源文件指纹 9fce6190d2d2
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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
    'ready',   (select count(*) from public.transfers
                 where status = 'ready' and expires_at > now()),
    'pending', (select count(*) from public.transfers where status = 'pending'),
    'expired', (select count(*) from public.transfers
                 where expires_at <= now() and status <> 'deleted'),
    'bytes',   (select coalesce(sum(size_bytes), 0) from public.files)
  );
$$;