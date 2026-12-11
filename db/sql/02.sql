-- schema.sql 第 2/7 段 · 共 21833 字符 · 源文件指纹 9fce6190d2d2
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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