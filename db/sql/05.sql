-- schema.sql 第 5/8 段 · 共 22450 字符 · 源文件指纹 7b750939e868
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



-- ============================================================
-- 一次往返完成整段业务
--
-- 为什么把这些搬进库：PostgREST 的每次调用都是一次 HTTPS 往返，
-- 而边缘函数到库隔着区域，往返延迟会随调用次数线性叠加。
-- 把"读—判—写"压进一个函数，接口侧就只剩一次网络等待。
--
-- 唯一的边界是 Blob：签发上传地址、确认对象存在、删除对象这三件
-- 数据库做不到，所以它们仍留在函数侧，也就决定了 upload_confirm /
-- release_transfer 这类接口压不到 1 次。
-- ============================================================

-- ------------------------------------------------------------
-- 上传：限流 → 内容去重 → 登记文件 → 建分享记录
-- 返回 { ok, code, blob_key, file_id, deduped }
-- deduped=true 时不需要再签发上传地址，客户端可直接用分享短码。
-- ------------------------------------------------------------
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

  -- 内容指纹 + 大小都一致才算同一份文件：命中就复用已有 Blob，直接 ready
  if v_hash is not null then
    select * into v_file
      from public.files
     where content_hash = v_hash and size_bytes = p_size_bytes and expires_at > now()
     limit 1;
    v_dedup := v_file.id is not null;
  end if;

  if v_file.id is null then
    begin
      insert into public.files (blob_key, content_hash, content_type, size_bytes, expires_at, uploader_ip)
      values (p_blob_key, v_hash, p_content_type, p_size_bytes, v_ttl, p_uploader_ip)
      returning * into v_file;
    exception when unique_violation then
      -- 并发下两个请求可能同时判定"未命中"再同时插入，唯一索引裁决后手；
      -- 此时对方那行已经存在，读回来复用即可（这就是秒传）。
      select * into v_file
        from public.files
       where blob_key = p_blob_key
          or (v_hash is not null and content_hash = v_hash and size_bytes = p_size_bytes)
       limit 1;
      v_dedup := v_file.id is not null;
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