-- schema.sql 第 8/8 段 · 共 22876 字符 · 源文件指纹 0c6f901802b6
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split



-- ============================================================
-- 数据访问策略
-- 表默认仅服务端私钥可访问；浏览器一律走 Cloud Functions。
-- 这里显式撤销匿名角色权限，避免误开放。
-- ============================================================
alter table public.transfers enable row level security;
alter table public.files enable row level security;
alter table public.rate_limit_events enable row level security;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
