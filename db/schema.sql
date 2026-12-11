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
-- 限流：一次往返完成"计数 + 写入"
-- 数据接口没有连接池，每次 HTTP 调用都是一次真实往返，
-- 所以把"查计数"和"记一次"压进同一条语句里，比在应用侧来回两次便宜一半。
-- 顺手把这个桶里已经出窗的事件删掉，限流表不会无限增长。
-- ============================================================
create or replace function public.hit_rate_limit(
  p_bucket text,
  p_limit integer,
  p_window_seconds integer default 600
)
returns json
language plpgsql
security definer
as $$
declare
  v_count integer;
  v_since timestamptz := now() - make_interval(secs => p_window_seconds);
begin
  select count(*) into v_count
    from public.rate_limit_events
   where bucket = p_bucket
     and created_at >= v_since;

  if v_count >= p_limit then
    return json_build_object(
      'allowed', false, 'count', v_count, 'remaining', 0, 'retryAfter', p_window_seconds
    );
  end if;

  insert into public.rate_limit_events (bucket) values (p_bucket);

  delete from public.rate_limit_events
   where bucket = p_bucket
     and created_at < v_since;

  return json_build_object(
    'allowed', true, 'count', v_count + 1,
    'remaining', greatest(0, p_limit - v_count - 1), 'retryAfter', 0
  );
end;
$$;

-- ============================================================
-- 下载：校验提取码 + 限流 + 扣次，一次往返
-- 原来应用侧要串行跑 6 次查询（读记录、两条限流的计数与写入、比对哈希、扣次），
-- 每次都是边缘函数到数据库的一次 HTTPS 往返。这里把判断和扣次合并到数据库内部，
-- 应用侧只发一次请求，返回结果里说明是哪一种结局。
--
-- 返回 { ok: true, row: {...} } 或 { ok: false, reason: ... }
-- reason 取值：not_found / pending / disabled / expired / need_passcode /
--              bad_passcode / rate_ip / rate_code / exhausted
-- 只回传下载需要的字段，passcode_hash 与明文一律不出库。
-- ============================================================
create or replace function public.request_download(
  p_code text,
  p_passcode_hash text default null,
  p_ip text default null,
  p_ip_limit integer default 8,
  p_code_limit integer default 30,
  p_window_seconds integer default 600
)
returns json
language plpgsql
security definer
as $$
declare
  v_row public.transfers;
  v_limit json;
begin
  select * into v_row from public.transfers where code = p_code;

  if v_row.id is null or v_row.status = 'deleted' then
    return json_build_object('ok', false, 'reason', 'not_found');
  end if;

  if v_row.status = 'pending' then
    return json_build_object(
      'ok', false, 'reason', 'pending',
      'created_at', v_row.created_at, 'id', v_row.id, 'blob_key', v_row.blob_key
    );
  end if;

  if v_row.status = 'disabled' then
    return json_build_object('ok', false, 'reason', 'disabled');
  end if;

  if v_row.expires_at <= now() then
    return json_build_object('ok', false, 'reason', 'expired');
  end if;

  if v_row.passcode_hash is not null then
    if p_passcode_hash is null or p_passcode_hash = '' then
      return json_build_object('ok', false, 'reason', 'need_passcode');
    end if;

    -- 两道限流：按 IP+短码挡单点爆破，按短码整体挡换 IP 的分布式尝试。
    -- 必须放在比对哈希之前，否则错误尝试不计入额度，限流就形同虚设。
    v_limit := public.hit_rate_limit(
      'passcode:' || coalesce(p_ip, 'unknown') || ':' || p_code, p_ip_limit, p_window_seconds
    );
    if not (v_limit ->> 'allowed')::boolean then
      return json_build_object('ok', false, 'reason', 'rate_ip');
    end if;

    v_limit := public.hit_rate_limit('passcode:code:' || p_code, p_code_limit, p_window_seconds);
    if not (v_limit ->> 'allowed')::boolean then
      return json_build_object('ok', false, 'reason', 'rate_code');
    end if;

    if p_passcode_hash <> v_row.passcode_hash then
      return json_build_object('ok', false, 'reason', 'bad_passcode');
    end if;
  end if;

  update public.transfers t
     set download_count   = t.download_count + 1,
         last_download_at = now()
   where t.code = p_code
     and t.status = 'ready'
     and t.expires_at > now()
     and t.download_count < t.max_downloads
  returning * into v_row;

  if not found then
    return json_build_object('ok', false, 'reason', 'exhausted');
  end if;

  return json_build_object(
    'ok', true,
    'row', json_build_object(
      'blob_key',      v_row.blob_key,
      'file_name',     v_row.file_name,
      'content_type',  v_row.content_type,
      'max_downloads', v_row.max_downloads,
      'download_count', v_row.download_count
    )
  );
end;
$$;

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
     and (p_status is null or p_status = '' or t.status = p_status)
     and (p_q is null or p_q = '' or t.file_name ilike '%' || p_q || '%' or t.code ilike '%' || p_q || '%');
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
