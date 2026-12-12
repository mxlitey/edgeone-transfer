-- schema.sql 第 3/8 段 · 共 23583 字符 · 源文件指纹 cc6f063073e0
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