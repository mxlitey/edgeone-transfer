-- 第 8/8 段 · 源指纹 3d82c87d8e62 · 勿直接改，改 schema.sql 后跑 npm run db:split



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
-- 不想逐个确认角色时，可以一次授给库里所有非系统角色（单租户部署适用）：
--   do $$
--   declare r record;
--   begin
--     for r in select rolname from pg_roles where rolname not like 'pg\_%' loop
--       execute format('grant execute on all functions in schema public to %I', r.rolname);
--     end loop;
--   end $$;
--
-- 恢复之后还剩两件事，别当成收尾了：
-- 1) 上面那个循环是按"所有非系统角色"整轮授的。库里若还有别的角色（报表、
--    调试、旧应用），它们现在也能调 admin_transfers_page —— 那支函数会吐出
--    passcode_plain 明文提取码与 uploader_ip。确认办法：看 application_name
--    是 PostgREST 的那个 usename，只留它，其余 revoke 掉。
-- 2) 新函数不会自动带上这个授权。上面 alter default privileges 把新函数的
--    EXECUTE 从 PUBLIC 撤了，却没有对应的 grant —— 所以下次往本文件里加函数，
--    部署后只有那一支回 42501，已存在的一个都不受影响。补一句即可（role 换成
--    确认过的名字）：
--      alter default privileges in schema public grant execute on functions to <role>;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
