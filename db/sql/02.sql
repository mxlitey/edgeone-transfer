-- 第 2/8 段 · 源指纹 597eda21365b · 勿直接改，改 schema.sql 后跑 npm run db:split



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