-- schema.sql 第 4/7 段 · 共 20227 字符 · 源文件指纹 49fa526f626e
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



-- ============================================================
-- 退还一次下载配额
-- 下载是流式代理：客户端在流送完之前断开（弱网、关页面、fetch 中断），
-- 服务端会调这个函数把刚扣掉的那次退回去，避免"次数没了、文件也没拿到"。
-- download_count > 0 是下限保护，任何并发都不可能把它减成负数。
-- ============================================================
create or replace function public.refund_download(p_code text)
returns void
language sql
security definer
as $$
  update public.transfers
     set download_count = download_count - 1
   where code = p_code
     and download_count > 0;
$$;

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