-- ============================================================
-- 临时文件中转站 · 数据库结构
-- 在 EdgeOne Makers 控制台 → PostgreSQL → SQL 编辑器中执行
-- ============================================================

-- 文件元数据表
create table if not exists public.transfers (
  id              uuid primary key default gen_random_uuid(),
  code            text not null unique,
  blob_key        text not null,
  file_name       text not null,
  content_type    text not null default 'application/octet-stream',
  size_bytes      bigint not null default 0,
  status          text not null default 'pending'
                  check (status in ('pending', 'ready', 'disabled', 'deleted')),
  passcode_hash   text,
  passcode_plain  text,
  content_hash    text,
  max_downloads   integer not null default 2 check (max_downloads between 1 and 10),
  download_count  integer not null default 0,
  expires_at      timestamptz not null,
  created_at      timestamptz not null default now(),
  last_download_at timestamptz,
  uploader_ip     text,
  note            text
);

create index if not exists transfers_code_idx          on public.transfers (code);
create index if not exists transfers_status_expires_idx on public.transfers (status, expires_at);
create index if not exists transfers_created_idx       on public.transfers (created_at desc);
create index if not exists transfers_ip_created_idx    on public.transfers (uploader_ip, created_at desc);

-- 老库补列：提取码明文只给管理后台回看用，校验仍然走 passcode_hash。
-- 没有这一列时上传不会失败（写入会退回只存哈希），但后台看不到提取码。
alter table public.transfers add column if not exists passcode_plain text;

-- 老库补列：文件内容的 sha256，用于"同一份内容只存一份字节"。
-- 空值表示这次上传没带指纹（老客户端或浏览器不支持），按普通上传处理。
alter table public.transfers add column if not exists content_hash text;
create index if not exists transfers_hash_idx on public.transfers (content_hash);

-- 限流事件表（滑动窗口计数用）
create table if not exists public.rate_limit_events (
  id          bigserial primary key,
  bucket      text not null,
  created_at  timestamptz not null default now()
);

create index if not exists rate_limit_bucket_idx on public.rate_limit_events (bucket, created_at desc);

-- ============================================================
-- 原子领取下载配额
-- 为什么用函数而不是"先查再改"：并发请求会同时读到 download_count
-- 相同的旧值，导致超发。UPDATE ... WHERE 在单条语句里完成判断与自增，
-- 由数据库的行锁保证原子性。
-- ============================================================
create or replace function public.claim_download(p_code text, p_passcode_hash text)
returns setof public.transfers
language plpgsql
security definer
as $$
declare
  v_row public.transfers;
begin
  update public.transfers
     set download_count   = download_count + 1,
         last_download_at = now()
   where code = p_code
     and status = 'ready'
     and expires_at > now()
     and download_count < max_downloads
     and (passcode_hash is null or passcode_hash = p_passcode_hash)
  returning * into v_row;

  if found then
    return next v_row;
  end if;

  return;
end;
$$;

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
-- ============================================================
create or replace function public.transfer_stats()
returns json
language sql
security definer
as $$
  select json_build_object(
    'total',   count(*),
    'ready',   count(*) filter (where status = 'ready' and expires_at > now()),
    'pending', count(*) filter (where status = 'pending'),
    'expired', count(*) filter (where expires_at <= now() and status <> 'deleted'),
    'bytes',   coalesce(sum(size_bytes), 0)
  )
  from public.transfers
  where status <> 'deleted';
$$;

-- ============================================================
-- 数据访问策略
-- 表默认仅服务端私钥可访问；浏览器一律走 Cloud Functions。
-- 这里显式撤销匿名角色权限，避免误开放。
-- ============================================================
alter table public.transfers enable row level security;
alter table public.rate_limit_events enable row level security;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
