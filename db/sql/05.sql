-- 第 5/8 段 · 源指纹 597eda21365b · 勿直接改，改 schema.sql 后跑 npm run db:split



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