-- schema.sql 第 3/8 段 · 共 22876 字符 · 源文件指纹 0c6f901802b6
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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
     and (
       p_status is null or p_status = ''
       -- 'ready' 不是直接取列值：真正的"可用"要就绪、没过期、次数还没用完。
       -- 与 transfer_stats 和 /api/file/:code 三处保持同一判定，改一处就得三处同步。
       or (p_status = 'ready' and t.status = 'ready' and t.expires_at > now()
           and t.download_count < t.max_downloads)
       or (p_status <> 'ready' and t.status = p_status)
     )
     and (p_q is null or p_q = '' or t.file_name ilike '%' || p_q || '%' or t.code ilike '%' || p_q || '%');
$$;