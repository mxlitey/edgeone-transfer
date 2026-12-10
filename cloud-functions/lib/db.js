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
