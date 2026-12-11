-- schema.sql 第 7/8 段 · 共 22634 字符 · 源文件指纹 37f963241a43
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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
-- 这里显式撤销匿名角色权限，避免误开放。
-- ============================================================
alter table public.transfers enable row level security;