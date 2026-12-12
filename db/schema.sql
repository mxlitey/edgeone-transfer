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
-- 退役：claim_download
--
-- 这是最早那版"只负责原子扣次"的函数，后来整段下载判断并进了
-- request_download（读记录 + 判状态 + 验提取码 + 两道限流 + 扣次）。
-- 它现在没有调用方，却仍是第二个能把 download_count 加一的地方，
-- 而且绕过 RLS —— 日后误调会静默少一次下载额度，从接口层看不出来。
--
-- 只删定义不够：线上库里那份还在，所以这里显式 drop 掉，
-- 免得以后有人翻到旧版本又把它 create 回来。
-- ============================================================
drop function if exists public.claim_download(text, text);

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
-- 一条链接"此刻能不能下载"：就绪 + 没到期 + 次数还没用完
--
-- 三件事都在表达同一个事实，所以只允许有一个定义：统计的 ready、后台筛选的
-- "可用"、下载接口的准入，全部调这里。之前这段条件散在四处内联，改一处忘另一处
-- 就会立刻出现"统计说 0、筛选说 1"这种自相矛盾的读数。
-- 用 stable 不用 immutable：结果依赖 now()。
-- ============================================================
create or replace function public.transfer_usable(
  p_status text,
  p_expires_at timestamptz,
  p_download_count integer,
  p_max_downloads integer
)
returns boolean
language sql
stable
as $$
  select p_status = 'ready'
     and p_expires_at > now()
     and p_download_count < p_max_downloads;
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

  -- 这里是扣次的唯一闸门，也是"能不能下载"的最后一票：条件必须与
  -- transfer_usable 完全一致，所以直接调它——并发下两个请求会在这里争同一行，
  -- 后到的那个看到次数已涨上去，`not found` 退成 exhausted。
  update public.transfers t
     set download_count   = t.download_count + 1,
         last_download_at = now()
   where t.code = p_code
     and public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads)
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
-- 退役：transfer_count
--
-- 原本给后台分页单独取总数用，后来 admin_transfers_page 把
-- 当页 + 总数 + 统计合并成一次往返，总数在它内部就算好了。
-- 留着是纯多余，且里面的筛选条件与 admin_transfers_page 是重复的两份。
-- ============================================================
drop function if exists public.transfer_count(text, text);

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

-- 以下函数把"读—判—写"压进一次往返，理由见 PROJECT_MAP.md「往返账本」。

-- ------------------------------------------------------------
-- 上传：限流 → 内容去重 → 登记文件 → 建分享记录；秒传命中则不签发上传地址。
-- 秒传要四个条件同时成立：指纹、大小、未过期、该 blob_key 已有 ready 记录在
-- 引用（第四条排除"另一条上传还在半路"）；存在性按 blob_key 查，有索引。
-- 为什么这么判、并发怎么兜底，见 PROJECT_MAP.md §4 / §10。
-- ⚠ 本函数已贴近 4000 字符，加注释先看 npm run db:split 报的余量。
create or replace function public.begin_upload(
  p_code text,
  p_blob_key text,
  p_file_name text,
  p_content_type text,
  p_size_bytes bigint,
  p_content_hash text default null,
  p_passcode_hash text default null,
  p_passcode_plain text default null,
  p_max_downloads integer default 2,
  p_ttl_seconds integer default 86400,
  p_uploader_ip text default null,
  p_rate_bucket text default null,
  p_rate_limit integer default 10,
  p_window_seconds integer default 600
)
returns json
language plpgsql
security definer
as $$
declare
  v_limit json;
  v_file  public.files;
  v_dedup boolean := false;
  v_hash  text := nullif(btrim(coalesce(p_content_hash, '')), '');
  -- 有效期由库自己算：传秒数而不是时间戳，省掉一次字符串到 timestamptz 的转换风险，
  -- 也保证 files 与 transfers 两个到期时间是同一个 now()
  v_ttl   timestamptz := now() + make_interval(secs => greatest(coalesce(p_ttl_seconds, 86400), 60));
begin
  if p_rate_bucket is not null then
    v_limit := public.hit_rate_limit(p_rate_bucket, p_rate_limit, p_window_seconds);
    if not (v_limit ->> 'allowed')::boolean then
      return json_build_object(
        'ok', false, 'reason', 'rate',
        'retryAfter', coalesce((v_limit ->> 'retryAfter')::integer, p_window_seconds)
      );
    end if;
  end if;

  -- 四条件见头注释；存在性按 blob_key 查（有索引），不用 file_id（没有索引）
  if v_hash is not null then
    select * into v_file
      from public.files f
     where f.content_hash = v_hash
       and f.size_bytes = p_size_bytes
       and f.expires_at > now()
       and exists (
         select 1 from public.transfers t
          where t.blob_key = f.blob_key and t.status = 'ready'
       )
     limit 1;
    v_dedup := v_file.id is not null;
  end if;

  if v_file.id is null then
    begin
      insert into public.files (blob_key, content_hash, content_type, size_bytes, expires_at, uploader_ip)
      values (p_blob_key, v_hash, p_content_type, p_size_bytes, v_ttl, p_uploader_ip)
      returning * into v_file;
      exception when unique_violation then
        -- 并发兜底：唯一索引裁决后手，读回对方那行；算不算秒传仍看有没有
        -- ready 记录（理由见头注释）
        select * into v_file
          from public.files
         where blob_key = p_blob_key
            or (v_hash is not null and content_hash = v_hash and size_bytes = p_size_bytes)
         limit 1;
        select exists (
          select 1 from public.transfers t
           where t.blob_key = v_file.blob_key and t.status = 'ready'
        ) into v_dedup;
      end;
  end if;

  if v_file.id is null then
    return json_build_object('ok', false, 'reason', 'file_write_failed');
  end if;

  -- 保留期只往后推：多条分享共用一份字节时，它必须活到最后一条结束
  if v_file.expires_at < v_ttl then
    update public.files set expires_at = v_ttl where id = v_file.id;
  end if;

  begin
    insert into public.transfers (
      code, file_id, blob_key, file_name, content_type, size_bytes, status,
      passcode_hash, passcode_plain, max_downloads, expires_at, uploader_ip
    ) values (
      p_code, v_file.id, v_file.blob_key, p_file_name, p_content_type, p_size_bytes,
      case when v_dedup then 'ready' else 'pending' end,
      p_passcode_hash, p_passcode_plain, p_max_downloads, v_ttl, p_uploader_ip
    );
  exception when unique_violation then
    -- 短码撞了：概率约 1/10^9，交给调用方换一个再试，不在库里重试
    return json_build_object('ok', false, 'reason', 'code_conflict');
  end;

  return json_build_object(
    'ok', true, 'code', p_code, 'blob_key', v_file.blob_key,
    'file_id', v_file.id, 'deduped', v_dedup
  );
end;
$$;

-- ------------------------------------------------------------
-- 确认上传：转正 + 延长文件保留期，一条语句
-- 对象是否存在由调用方用 store.list 判定（库看不见对象存储）
-- ------------------------------------------------------------
create or replace function public.confirm_upload(p_code text, p_size_bytes bigint default null)
returns json
language plpgsql
security definer
as $$
declare
  v_row public.transfers;
begin
  update public.transfers t
     set status     = 'ready',
         size_bytes = coalesce(p_size_bytes, t.size_bytes)
   where t.code = p_code
     and t.status = 'pending'
  returning * into v_row;

  if v_row.id is null then
    return json_build_object('ok', false, 'reason', 'not_pending');
  end if;

  if v_row.file_id is not null then
    update public.files f
       set expires_at = v_row.expires_at
     where f.id = v_row.file_id and f.expires_at < v_row.expires_at;
  end if;

  return json_build_object('ok', true, 'code', v_row.code, 'expires_at', v_row.expires_at);
end;
$$;

-- ------------------------------------------------------------
-- 后台列表：当页 + 总数 + 统计，一次往返
-- 客户端没有 or()，这里替它做（SQL 里 or 是免费的）
-- ------------------------------------------------------------
create or replace function public.admin_transfers_page(
  p_page integer default 1,
  p_page_size integer default 10,
  p_status text default '',
  p_q text default ''
)
returns json
language plpgsql
security definer
as $$
declare
  v_size   integer := least(greatest(coalesce(p_page_size, 10), 1), 50);
  v_page   integer := greatest(coalesce(p_page, 1), 1);
  v_offset integer := (v_page - 1) * v_size;
  v_q      text    := nullif(btrim(coalesce(p_q, '')), '');
  v_total  integer;
  v_items  json;
begin
  select count(*) into v_total
    from public.transfers t
   where t.status <> 'deleted'
     and (
       p_status is null or p_status = ''
       or (p_status = 'ready'
           and public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads))
       or (p_status = 'unusable'
           and not public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads))
       or (p_status not in ('ready', 'unusable') and t.status = p_status)
     )
     and (v_q is null or t.file_name ilike '%' || v_q || '%' or t.code ilike '%' || v_q || '%');

  select coalesce(json_agg(x), '[]'::json) into v_items
    from (
      select t.id, t.code, t.blob_key, t.file_id, t.file_name, t.content_type,
             t.size_bytes, t.status, t.max_downloads, t.download_count,
             t.expires_at, t.created_at, t.last_download_at, t.uploader_ip, t.note,
             t.passcode_hash, t.passcode_plain
        from public.transfers t
       where t.status <> 'deleted'
         and (
           p_status is null or p_status = ''
           or (p_status = 'ready'
               and public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads))
           or (p_status = 'unusable'
               and not public.transfer_usable(t.status, t.expires_at, t.download_count, t.max_downloads))
           or (p_status not in ('ready', 'unusable') and t.status = p_status)
         )
         and (v_q is null or t.file_name ilike '%' || v_q || '%' or t.code ilike '%' || v_q || '%')
       order by t.created_at desc
       limit v_size offset v_offset
    ) x;

  return json_build_object(
    'items', v_items, 'total', v_total, 'page', v_page, 'pageSize', v_size,
    'stats', public.transfer_stats()
  );
end;
$$;

-- ------------------------------------------------------------
-- 后台改一条：改次数/备注
-- 传 null 表示这一项不改
--
-- 这里曾经还能改 expires_at（"延期一天"），已去掉：保留期由上传时定死，
-- 延长它等于给一条本该消失的链接续命，而 files.expires_at 只升不降的
-- 设计也建立在"到期时间只由上传决定"之上。
-- ------------------------------------------------------------
create or replace function public.patch_transfer(
  p_id uuid,
  p_max_downloads integer default null,
  p_note text default null
)
returns json
language plpgsql
security definer
as $$
declare
  v_row public.transfers;
begin
  update public.transfers t
     set max_downloads = coalesce(p_max_downloads, t.max_downloads),
         note          = coalesce(p_note, t.note)
   where t.id = p_id
  returning * into v_row;

  if v_row.id is null then
    return json_build_object('ok', false, 'reason', 'not_found');
  end if;

  return json_build_object('ok', true, 'row', to_jsonb(v_row));
end;
$$;

-- ------------------------------------------------------------
-- 删除前的引用检查：这个 Blob 还有没有别的记录在指
-- 必须单独一次：对象删除要夹在"查引用"和"删记录"之间，
-- 而删对象是 Blob 的事，数据库插不进去。
-- ------------------------------------------------------------
create or replace function public.transfer_shared(p_blob_key text, p_exclude_id uuid)
returns boolean
language sql
security definer
as $$
  select exists (
    select 1 from public.transfers
     where blob_key = p_blob_key and id <> p_exclude_id
  );
$$;

-- 删除记录 + 清文件行（对象已在调用方删过了）
create or replace function public.drop_transfer(p_id uuid, p_blob_key text default null)
returns json
language plpgsql
security definer
as $$
declare
  v_shared boolean := false;
begin
  delete from public.transfers where id = p_id;

  if p_blob_key is not null then
    select exists (select 1 from public.transfers where blob_key = p_blob_key) into v_shared;
    if not v_shared then
      delete from public.files where blob_key = p_blob_key;
    end if;
  end if;

  return json_build_object('ok', true, 'shared', v_shared);
end;
$$;

-- ------------------------------------------------------------
-- 过期清理只删记录，不碰字节。
--
-- 一份字节可能被多条记录共用（秒传），"记录到期"不等于"字节无人使用"。
-- 字节的生死只看 files.expires_at —— 它在上传、确认两处都会被推到
-- 所有引用者里最晚的那个时间（"延期一天"去掉后，就没有第三个推高它的入口了）。真正的回收由 cron 的孤儿对账按引用关系做，
-- 那时才需要判断"还有没有人在指它"。
-- ------------------------------------------------------------
create or replace function public.expire_transfers(p_limit integer default 300)
returns integer
language plpgsql
security definer
as $$
declare
  v_removed integer := 0;
begin
  delete from public.transfers t
   where t.id in (
     select id from public.transfers
      where expires_at <= now()
      order by expires_at
      limit greatest(coalesce(p_limit, 300), 1)
   );
  get diagnostics v_removed = row_count;
  return v_removed;
end;
$$;

-- 批量删记录 + 清文件行（对象已在调用方删过了）
-- 不变式与单条版一致：删完之后仍被引用的 key，文件行必须留着
create or replace function public.drop_transfers(
  p_ids uuid[], p_blob_keys text[] default null
)
returns json
language plpgsql
security definer
as $$
declare
  v_removed integer := 0;
  v_files   integer := 0;
  v_keys    text[];
begin
  if p_ids is null or array_length(p_ids, 1) is null then
    return json_build_object('ok', true, 'removed', 0, 'files', 0);
  end if;

  delete from public.transfers where id = any(p_ids);
  get diagnostics v_removed = row_count;

  select array_agg(distinct k) into v_keys
    from unnest(coalesce(p_blob_keys, '{}'::text[])) as k
   where k is not null and btrim(k) <> '';

  if v_keys is not null then
    delete from public.files f
     where f.blob_key = any(v_keys)
       and not exists (
         select 1 from public.transfers t where t.blob_key = f.blob_key
       );
    get diagnostics v_files = row_count;
  end if;

  return json_build_object('ok', true, 'removed', v_removed, 'files', v_files);
end;
$$;

-- ============================================================
-- 数据访问策略
-- 表默认仅服务端私钥可访问；浏览器一律走 Cloud Functions。
--
-- 三张表开 RLS 只挡住了"直接读写表"。真正危险的是函数：`create function`
-- 默认把 EXECUTE 授给 PUBLIC，而这批函数全是 security definer —— 以 owner
-- 身份运行，**完全绕过 RLS**。PostgREST 又会把它们暴露成
-- POST /rest/v1/rpc/<name>，于是"开了 RLS 就安全"这个前提根本不成立：
-- 谁能调 admin_transfers_page，谁就能拿到全部记录 + passcode_plain 明文
-- 提取码 + uploader_ip；drop_transfers / expire_transfers / patch_transfer
-- 则直接是删改入口。
--
-- 所以这里必须真的撤销，而不是"打算撤销"：
-- ============================================================
alter table public.transfers enable row level security;
alter table public.files enable row level security;
alter table public.rate_limit_events enable row level security;

-- 撤销匿名角色对这些函数的执行权。
-- 用 PUBLIC 而不是 anon / authenticated：这两个角色是 Supabase 的约定，
-- Makers 的库里根本没有，写了会直接报 role does not exist。
revoke execute on all functions in schema public from public;

-- 以后新建的函数也别再默认开放（这条对"按本文件重建"有效；
-- 有人用别的角色跑 DDL 时要各自执行一次）。
alter default privileges in schema public revoke execute on functions from public;

-- 执行后必须自测一次上传 / 下载 / 后台列表。
--
-- 若上传报「写入记录失败」、后台登录报 503，就是这个坑：PostgREST 用的角色
-- 不是这批函数的 owner，revoke 之后它连执行权也没了（报 42501 permission denied）。
-- 先看谁本来就能进这个 schema（进不去就谈不上执行权）：
--   select rolname from pg_roles
--    where rolcanlogin and has_schema_privilege(rolname, 'public', 'USAGE');
-- 再授权（role 换成上面查到的）：
--   grant execute on all functions in schema public to <role>;
--
-- 图省事的临时恢复（等于没做这次加固，但立刻可用）：
--   grant execute on all functions in schema public to public;
--
-- 恢复执行权时，不要认 pg_stat_activity.usename，也不要认连接池的 application_name。
-- 实测 PostgREST 按 API Key 的类型切换角色：同一个 POST /rest/v1/rpc/transfer_stats，
-- 带 publishable key 报 `permission denied for schema public`，带 secret key 返 200。
-- usename 只是登录角色，参与权限检查的是切换之后那个，按它授权会授偏——
-- 症状是"重新执行一遍 08 段，接口又坏了"，而报错指向的仍是 42501。
--
-- 真正该问的是：谁本来就能进 public schema？给它 EXECUTE 才算有效授权；
-- 没有 USAGE 的角色即便给了 EXECUTE 也调不到（publishable key 那条路就是这样被挡住的）。
do $$
declare
  r       record;
  v_count int := 0;
begin
  for r in
    select rolname
      from pg_roles
     where rolcanlogin
       and not rolsuper
       and has_schema_privilege(rolname, 'public', 'USAGE')
  loop
    execute format('grant execute on all functions in schema public to %I', r.rolname);
    -- 新函数也要跟上：上面 alter default privileges 只撤了 PUBLIC 的授权，没有
    -- 对应的 grant。少了这一句，下次加函数时只有新加那一支回 42501、已存在的全好，
    -- 这种"单接口坏"比全站故障更难联。
    execute format(
      'alter default privileges in schema public grant execute on functions to %I', r.rolname
    );
    v_count := v_count + 1;
  end loop;

  -- 一个都没匹配上就说明这套判定不适用于当前库，宁可当场报错也别静默跳过
  if v_count = 0 then
    raise exception '没有任何可登录角色持有 public schema 的 USAGE，请按上面的手工 grant 处理';
  end if;
  raise notice '函数执行权已授给 % 个可登录角色（含以后新建的函数）', v_count;
end $$;

-- 手工恢复（DO 块没跑或不想用它时）：
--   grant execute on all functions in schema public to <role>;
--   alter default privileges in schema public grant execute on functions to <role>;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
