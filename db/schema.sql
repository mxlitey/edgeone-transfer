-- ============================================================
-- 临时文件中转站 · 数据库结构
-- 在 EdgeOne Makers 控制台 → PostgreSQL → SQL 编辑器中执行
-- 整个文件可重复执行（全部 if not exists / 幂等回填）
-- ============================================================

-- ------------------------------------------------------------
-- 文件信息表：一个 Blob 一行。
-- 内容指纹、类型、大小、上传时间、保留期限属于"文件本身"，
-- 不属于某一次分享——同一份内容被分享多次时，这些字段只有一份。
-- ------------------------------------------------------------
create table if not exists public.files (
  id              uuid primary key default gen_random_uuid(),
  blob_key        text not null unique,
  content_hash    text,
  content_type    text not null default 'application/octet-stream',
  size_bytes      bigint not null default 0,
  expires_at      timestamptz not null,
  created_at      timestamptz not null default now(),
  uploader_ip     text
);

create index if not exists files_expires_idx on public.files (expires_at);
-- 同一份内容只允许登记一次：并发插入时由这个唯一索引裁决
create unique index if not exists files_hash_size_idx
  on public.files (content_hash, size_bytes)
  where content_hash is not null;

-- 文件元数据表（分享记录）
create table if not exists public.transfers (
  id              uuid primary key default gen_random_uuid(),
  code            text not null unique,
  file_id         uuid references public.files (id) on delete set null,
  blob_key        text not null,
  file_name       text not null,
  content_type    text not null default 'application/octet-stream',
  size_bytes      bigint not null default 0,
  status          text not null default 'pending'
                  check (status in ('pending', 'ready', 'disabled', 'deleted')),
  passcode_hash   text,
  passcode_plain  text,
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
create index if not exists transfers_blob_idx          on public.transfers (blob_key);

-- 老库补列：提取码明文只给管理后台回看用，校验仍然走 passcode_hash。
-- 没有这一列时上传不会失败（写入会退回只存哈希），但后台看不到提取码。
alter table public.transfers add column if not exists passcode_plain text;

-- 老库补列：关联到文件信息表。
-- 没有这一列时上传不会失败（退化为"分享记录自带 blob_key"的老结构），但没有秒传。
alter table public.transfers add column if not exists file_id uuid;

-- 老库回填：按 blob_key 分组，一个 Blob 一条 files 记录，再回写 file_id。
-- 只在 files 里没有这一行时插入，重复执行不会产生重复数据。
insert into public.files (blob_key, content_type, size_bytes, created_at, expires_at, uploader_ip)
select t.blob_key,
       max(t.content_type),
       max(t.size_bytes),
       min(t.created_at),
       max(t.expires_at),
       max(t.uploader_ip)
  from public.transfers t
 where t.blob_key is not null
   and not exists (select 1 from public.files f where f.blob_key = t.blob_key)
 group by t.blob_key;

update public.transfers t
   set file_id = f.id
  from public.files f
 where t.blob_key = f.blob_key
   and t.file_id is null;

-- 回填完成后再补外键（新建库上面建表时已经带上了，这里只给老库补）
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'transfers_file_id_fkey') then
    alter table public.transfers
      add constraint transfers_file_id_fkey
      foreign key (file_id) references public.files (id) on delete set null;
  end if;
end $$;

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

-- ============================================================
-- 数据访问策略
-- 表默认仅服务端私钥可访问；浏览器一律走 Cloud Functions。
-- 这里显式撤销匿名角色权限，避免误开放。
-- ============================================================
alter table public.transfers enable row level security;
alter table public.files enable row level security;
alter table public.rate_limit_events enable row level security;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
