const MAX_FILE_BYTES = 25 * 1024 * 1024; // 免费版 Blob 单值上限
const DEFAULT_STORE = "transfers";

// 有效期固定一天：产品层面不再提供其它档位，
// 少一个自由度就少一种"用户以为传了 7 天、实际配置错了"的故障面。
const TRANSFER_TTL_SECONDS = 24 * 3600;

// 预签名上传 URL 的有效期。它决定了"上传窗口"有多长：
// 超过这个时间的 pending 记录，其 URL 一定已失效，记录与残留对象都可以安全回收。
const UPLOAD_URL_TTL_SECONDS = 15 * 60;

// 上传窗口 + 5 分钟缓冲：留给慢速网络下 PUT 收尾、confirm 往返的时间。
const PENDING_TTL_SECONDS = UPLOAD_URL_TTL_SECONDS + 5 * 60;

function parseKeys(raw) {
  return String(raw || "")
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function getConfig(env) {
  return {
    pgUrl: env.MY_PG_URL,
    pgSecret: env.MY_PG_SECRET_KEY,
    adminPassword: env.ADMIN_PASSWORD,
    tokenSecret: env.ADMIN_TOKEN_SECRET || env.ADMIN_PASSWORD || "",
    storeName: env.BLOB_STORE_NAME || DEFAULT_STORE,
    baseUrl: (env.APP_BASE_URL || "").replace(/\/$/, ""),
    maxFileBytes: MAX_FILE_BYTES,
    ttlSeconds: TRANSFER_TTL_SECONDS,
    uploadUrlTtlSeconds: UPLOAD_URL_TTL_SECONDS,
    pendingTtlSeconds: PENDING_TTL_SECONDS,
    apiKeys: parseKeys(env.TRANSFER_API_KEYS || env.API_KEYS || env.API_KEY),
  };
}
