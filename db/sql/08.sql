-- schema.sql 第 8/8 段 · 共 22634 字符 · 源文件指纹 37f963241a43
-- 由 db/split.mjs 生成，请勿直接修改；改 schema.sql 后执行 npm run db:split


alter table public.files enable row level security;
alter table public.rate_limit_events enable row level security;
-- 不加任何 policy = 对 anon / authenticated 全部拒绝，仅 secret key 可用
