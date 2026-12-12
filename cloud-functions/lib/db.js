import { createClient } from "@edgeone/makers-pg";

const cache = new WeakMap();

export function getDb(env) {
  if (!env.MY_PG_URL || !env.MY_PG_SECRET_KEY) {
    throw new Error("PostgreSQL 尚未绑定：缺少 MY_PG_URL / MY_PG_SECRET_KEY");
  }
  let client = cache.get(env);
  if (!client) {
    client = createClient(env.MY_PG_URL, env.MY_PG_SECRET_KEY);
    cache.set(env, client);
  }
  return client;
}

/**
 * rpc 的 data 恒为数组（RETURNS json 时就是 [ {...} ]），单行取首元素。
 * 数组也可能为空（函数没有 return），取出来是 undefined。
 */
export function rpcValue(data) {
  return Array.isArray(data) ? data[0] : data;
}

/**
 * schema 缓存里找不到该函数——只可能是 db/schema.sql 没重跑。
 * 这是配置错误，应当当场暴露，而不是降级成另一条慢路径。
 */
export function isMissingFunction(error) {
  return error?.code === "PGRST202";
}

/**
 * 权限不足（Postgres 42501 / PostgREST 透传）。
 *
 * 典型来源：`db/sql/08.sql` 里那句 `revoke execute ... from public` 执行了，
 * 但没有把执行权显式授给 PostgREST 实际使用的角色 —— 于是每个 RPC 都变成
 * "permission denied for function xxx"。
 *
 * 单独识别它的理由：这类故障看起来像"数据库坏了"或"函数没建"，
 * 实际只是少了一句 grant。错误码明确，就别让人去猜。
 */
export function isPermissionDenied(error) {
  return error?.code === "42501" || /permission denied/i.test(error?.message || "");
}
