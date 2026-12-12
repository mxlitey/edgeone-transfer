-- 第 8/8 段 · 源指纹 4f11f9212232 · 勿直接改，改 schema.sql 后跑 npm run db:split



-- ============================================================
-- 数据访问策略
-- 表默认仅服务端私钥可访问；浏览器一律走 Cloud Functions。
--
-- 三张表开 RLS 只挡住了"直接读写表"。真正危险的是函数：`create function`
-- 默认把 EXECUTE 授给 PUBLIC，而这批函数全是 security definer —— 以 owner
-- 身份运行，**完全绕过 RLS**。PostgREST 又会把它们暴露成
-- POST /rest/v1/rpc/<name>，于是"开了 RLS 就安全"这个前提根本不成立：
-- 谁能调 admin_transfers_page，谁就能拿到全部记录 + passcode_plain 明文
-- 提取码 + uploader_ip；drop_transfers / expire_transfers / patch_transfer
-- 则直接是删改入口。
--
-- 所以这里必须真的撤销，而不是"打算撤销"：
-- ============================================================
alter table public.transfers enable row level security;
alter table public.files enable row level security;
alter table public.rate_limit_events enable row level security;

-- 撤销匿名角色对这些函数的执行权。
-- 用 PUBLIC 而不是 anon / authenticated：这两个角色是 Supabase 的约定，
-- Makers 的库里根本没有，写了会直接报 role does not exist。
revoke execute on all functions in schema public from public;

-- 以后新建的函数也别再默认开放（这条对"按本文件重建"有效；
-- 有人用别的角色跑 DDL 时要各自执行一次）。
alter default privileges in schema public revoke execute on functions from public;

-- 执行后必须自测一次上传 / 下载 / 后台列表。
--
-- 若上传报「写入记录失败」、后台登录报 503，就是这个坑：PostgREST 用的角色
-- 不是这批函数的 owner，revoke 之后它连执行权也没了（报 42501 permission denied）。
-- 先看谁本来就能进这个 schema（进不去就谈不上执行权）：
--   select rolname from pg_roles
--    where rolcanlogin and has_schema_privilege(rolname, 'public', 'USAGE');
-- 再授权（role 换成上面查到的）：
--   grant execute on all functions in schema public to <role>;
--
-- 图省事的临时恢复（等于没做这次加固，但立刻可用）：
--   grant execute on all functions in schema public to public;
--
-- 恢复执行权时，不要认 pg_stat_activity.usename，也不要认连接池的 application_name。
-- 实测 PostgREST 按 API Key 的类型切换角色：同一个 POST /rest/v1/rpc/transfer_stats，
-- 带 publishable key 报 `permission denied for schema public`，带 secret key 返 200。
-- usename 只是登录角色，参与权限检查的是切换之后那个，按它授权会授偏——
-- 症状是"重新执行一遍 08 段，接口又坏了"，而报错指向的仍是 42501。
--
-- 真正该问的是：谁本来就能进 public schema？给它 EXECUTE 才算有效授权；
-- 没有 USAGE 的角色即便给了 EXECUTE 也调不到（publishable key 那条路就是这样被挡住的）。
do $$
declare
  r       record;
  v_count int := 0;
begin
  for r in
    select rolname
      from pg_roles
     where rolcanlogin
       and not rolsuper
       and has_schema_privilege(rolname, 'public', 'USAGE')
  loop
    execute format('grant execute on all functions in schema public to %I', r.rolname);
    -- 新函数也要跟上：上面 alter default privileges 只撤了 PUBLIC 的授权，没有
    -- 对应的 grant。少了这一句，下次加函数时只有新加那一支回 42501、已存在的全好，
    -- 这种"单接口坏"比全站故障更难联。
    execute format(
      'alter default privileges in schema public grant execute on functions to %I', r.rolname
    );
    v_count := v_count + 1;
  end loop;

  -- 一个都没匹配上就说明这套判定不适用于当前库，宁可当场报错也别静默跳过
  if v_count = 0 then
    raise exception '没有任何可登录角色持有 public schema 的 USAGE，请按上面的手工 grant 处理';
  end if;
  raise notice '函数执行权已授给 % 个可登录角色（含以后新建的函数）', v_count;
end $$;

-- 手工恢复（DO 块没跑或不想用它时）：
--   grant execute on all functions in schema public to <role>;
--   alter default privileges in schema public grant execute on functions to <role>;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
