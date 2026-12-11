// 基于 PostgreSQL 的滑动窗口限流。
// 设计取向：限流表异常时降级放行，不把防护能力变成可用性单点。
//
// 计数与写入合并在一个数据库函数里（hit_rate_limit），应用侧只发一次请求：
// 之前是"查计数 + 插一条"两次往返，而这个客户端连 count 都拿不到（返回恒为 0），
// 等于两次白跑、且限流从不生效。
//
// 函数还没建（迁移未执行）时直接放行并标记 degraded：
// 与其退回那套不起作用的两次查询，不如干脆不加延迟。
export async function hitRateLimit(db, bucket, limit, windowSeconds) {
  try {
    const { data, error } = await db.rpc("hit_rate_limit", {
      p_bucket: bucket,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });
    if (error) return { allowed: true, degraded: true };

    const result = Array.isArray(data) ? data[0] : data;
    if (!result) return { allowed: true, degraded: true };

    return {
      allowed: result.allowed !== false,
      remaining: Number(result.remaining ?? 0),
      retryAfter: Number(result.retryAfter || windowSeconds),
      degraded: false,
    };
  } catch {
    return { allowed: true, degraded: true };
  }
}
