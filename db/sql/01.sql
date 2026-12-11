-- schema.sql 第 1/7 段 · 共 21833 字符 · 源文件指纹 9fce6190d2d2
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split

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