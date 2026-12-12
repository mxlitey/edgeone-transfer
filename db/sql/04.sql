-- schema.sql 第 4/8 段 · 共 23583 字符 · 源文件指纹 cc6f063073e0
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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