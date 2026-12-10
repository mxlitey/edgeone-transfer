// 基于 PostgreSQL 的滑动窗口限流。
// 设计取向：限流表异常时降级放行，不把防护能力变成可用性单点。
export async function hitRateLimit(db, bucket, limit, windowSeconds) {
  const since = new Date(Date.now() - windowSeconds * 1000).toISOString();

  const { count, error } = await db
    .from("rate_limit_events")
    .select("id", { count: "exact", head: true })
    .eq("bucket", bucket)
    .gte("created_at", since);

  if (error) return { allowed: true, degraded: true };
  if ((count ?? 0) >= limit) {
    return { allowed: false, retryAfter: windowSeconds, remaining: 0 };
  }

  const { error: insertError } = await db.from("rate_limit_events").insert({ bucket });
  if (insertError) return { allowed: true, degraded: true };

  return { allowed: true, remaining: Math.max(0, limit - count - 1) };
}
