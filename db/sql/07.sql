-- schema.sql 第 7/7 段 · 共 20227 字符 · 源文件指纹 49fa526f626e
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

-- ============================================================
-- 数据访问策略
-- 表默认仅服务端私钥可访问；浏览器一律走 Cloud Functions。
-- 这里显式撤销匿名角色权限，避免误开放。
-- ============================================================
alter table public.transfers enable row level security;
alter table public.files enable row level security;
alter table public.rate_limit_events enable row level security;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
