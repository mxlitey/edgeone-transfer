-- schema.sql 第 7/7 段 · 共 21878 字符 · 源文件指纹 810aba92864d
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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
-- 批量版引用检查：一次问清这批 blob_key 里哪些还被别的记录引用。
-- 批内记录都要删，彼此不算"别的引用"，所以必须排除整批 id——
-- 否则秒传出来的共享记录会互相挡住，对象永远删不掉。
-- ------------------------------------------------------------
create or replace function public.transfer_shared_many(
  p_blob_keys text[], p_exclude_ids uuid[] default null
)
returns text[]
language sql
security definer
as $$
  select coalesce(array_agg(distinct t.blob_key), '{}'::text[])
    from public.transfers t
   where t.blob_key = any(coalesce(p_blob_keys, '{}'::text[]))
     and (p_exclude_ids is null or not (t.id = any(p_exclude_ids)));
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
alter table public.files enable row level security;
alter table public.rate_limit_events enable row level security;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
