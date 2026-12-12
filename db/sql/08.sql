-- 第 8/8 段 · 源指纹 597eda21365b · 勿直接改，改 schema.sql 后跑 npm run db:split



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
-- 先把角色找出来（找 application_name 不是 psql/console 的那些，通常是连接池）：
--   select usename, application_name, count(*) from pg_stat_activity
--    where usename is not null group by 1,2 order by 1;
-- 再授权（role 换成上面查到的 usename）：
--   grant execute on all functions in schema public to <role>;
--
-- 图省事的临时恢复（等于没做这次加固，但立刻可用）：
--   grant execute on all functions in schema public to public;
--
-- 恢复执行权时别猜角色，认连接池：客户端根本不直连库，全部经 Supavisor 转发，
-- 所以 pg_stat_activity 里 application_name 为 Supavisor 的那个 usename 就是
-- PostgREST 每条请求的 effective role（本部署是 pgdb_<id>_authenticator）。
--
-- 有一个不需要查库就能确定的证据：revoke 之后 RPC 报 42501 —— owner 对自己的
-- 函数有隐含 EXECUTE、撤不掉，所以报错的那个角色必然不是 owner。
do $$
declare v_role text;
begin
  select usename into v_role
    from pg_stat_activity
   where usename is not null
     and application_name like 'Supavisor%'
   order by (application_name = 'Supavisor') desc
   limit 1;

  if v_role is null then
    raise notice '没找到 Supavisor 的连接角色，跳过授权；请按本段末尾的手工 grant 处理';
    return;
  end if;

  execute format('grant execute on all functions in schema public to %I', v_role);
  -- 新函数也要跟上：上面 alter default privileges 只撤了 PUBLIC 的授权，没有
  -- 对应的 grant。少了这一句，下次加函数时只有新加那一支回 42501、已存在的全好，
  -- 这种"单接口坏"比全站故障更难联。
  execute format(
    'alter default privileges in schema public grant execute on functions to %I', v_role
  );
  raise notice '函数执行权已授给 %（含以后新建的函数）', v_role;
end $$;

-- 手工恢复（DO 块没跑或不想用它时）：
--   grant execute on all functions in schema public to <role>;
--   alter default privileges in schema public grant execute on functions to <role>;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
