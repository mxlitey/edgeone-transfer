const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

export function fail(message, status = 400) {
  return json({ error: message }, status);
}

export async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

/**
 * 取客户端 IP，只认平台注入的 `eo-connecting-ip`。
 *
 * 曾经按 `eo-connecting-ip` → `cf-connecting-ip` → `x-real-ip` → `x-forwarded-for`
 * 依次回退。后三个头客户端自己就能写，一旦边缘没有覆盖它们（换平台、自建反代、
 * 改了回源方式），"换个头的值"就等于换了个身份，上传配额与提取码限流一起失效。
 *
 * 取不到就统一落到 `unknown` 桶，而不是让调用方自报家门。代价是同一台机器上
 * 所有"没有平台头"的请求共用一个桶，所以调用方对 unknown 要放宽阈值
 * （见 init.js / download/[code].js 里的 `ip === "unknown"` 分支）。
 */
export function getIp(request) {
  return request.headers.get("eo-connecting-ip") || "unknown";
}

/**
 * 匿名接口的内部错误：详情进日志，对外只留一句通用文案。
 *
 * 直接把 `error.message` 返回给调用方，等于把 SQL 细节、表名、约束名送出去，
 * 帮对方省掉了探测成本。管理端接口不在此列——那边的调用方已经过鉴权。
 */
export function serverError(where, error, message = "服务暂时不可用，请稍后重试") {
  console.error(`[${where}] ${error?.code || ""} ${error?.message || error}`);
  return fail(message, 500);
}

export function methodNotAllowed(allowed) {
  return json({ error: `仅支持 ${allowed.join(" / ")}` }, 405, {
    allow: allowed.join(", "),
  });
}

// 分享链接必须是对方能打开的域名。运行时 request.url 里是平台回源域名
// （形如 pages-pro-54-f7b4.pages-scf-gz-pro.qcloudteo.com），直接拿来拼链接
// 等于把内部域名发给用户，所以先取边缘透传的原始 Host，最后才退回 request.url。
const INTERNAL_HOST = /(^|\.)(qcloudteo\.com|qcloud\.com|edgeone\.site)$/i;

export function originOf(request, configured) {
  if (configured) return configured;
  try {
    const url = new URL(request.url);
    const forwardedHost = (request.headers.get("x-forwarded-host") || "").split(",")[0].trim();
    const host = forwardedHost || (request.headers.get("host") || "").split(",")[0].trim();
    const forwardedProto = (request.headers.get("x-forwarded-proto") || "").split(",")[0].trim();
    const proto = forwardedProto || url.protocol.replace(":", "");

    if (host && !INTERNAL_HOST.test(host)) {
      return `${proto === "http" ? "http" : "https"}://${host}`;
    }
    return url.origin;
  } catch {
    return "";
  }
}
