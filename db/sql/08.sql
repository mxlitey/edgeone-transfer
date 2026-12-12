-- schema.sql 第 8/8 段 · 共 23583 字符 · 源文件指纹 cc6f063073e0
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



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

-- 执行后必须自测一次上传 / 下载 / 后台列表：
-- 若全部 503，说明 PostgREST 连接用的角色不是这批函数的 owner，
-- 需要显式授权给那个角色（用控制台里看到的角色名替换 <role>）：
--   grant execute on all functions in schema public to <role>;
-- 回滚成默认状态（等于没做这次加固）：
--   grant execute on all functions in schema public to public;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
