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
    // 只认独立变量，不再回退 ADMIN_PASSWORD。
    //
    // 这个值同时是管理令牌的签名密钥和提取码哈希的 pepper。早先写成
    // `env.ADMIN_TOKEN_SECRET || env.ADMIN_PASSWORD`，后果是"改登录密码"
    // 会静默地把所有已发出链接的提取码变成"提取码错误"——用户只会以为
    // 对方输错了，没有任何地方会报出来。两件事用一个值本来就是错的：
    // 一个是"我是不是管理员"，一个是"这份内容的提取码指纹"，生命周期不同。
    //
    // 现在它必填：用到它的地方（带提取码的上传/下载、后台登录）在它为空时
    // 一律 503，不做降级。公开链接的上传与下载不经过它对 pepper 的使用，
    // 所以不受影响——把故障面限制在"本来就依赖它"的那几条路径上。
    tokenSecret: env.ADMIN_TOKEN_SECRET || "",
    storeName: env.BLOB_STORE_NAME || DEFAULT_STORE,
    baseUrl: (env.APP_BASE_URL || "").replace(/\/$/, ""),
    maxFileBytes: MAX_FILE_BYTES,
    ttlSeconds: TRANSFER_TTL_SECONDS,
    uploadUrlTtlSeconds: UPLOAD_URL_TTL_SECONDS,
    pendingTtlSeconds: PENDING_TTL_SECONDS,
    apiKeys: parseKeys(env.TRANSFER_API_KEYS || env.API_KEYS || env.API_KEY),
  };
}

/** 需要 pepper / 令牌密钥的路径统一走这里，避免各自写一句提示语 */
export const MISSING_SECRET = "服务端未配置 ADMIN_TOKEN_SECRET，请先在环境变量里设置";
