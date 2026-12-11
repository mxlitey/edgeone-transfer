-- schema.sql 第 6/8 段 · 共 22450 字符 · 源文件指纹 7b750939e868
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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