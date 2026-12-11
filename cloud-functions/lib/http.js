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

export function getIp(request) {
  const h = request.headers;
  const forwarded = h.get("x-forwarded-for");
  return (
    h.get("eo-connecting-ip") ||
    h.get("cf-connecting-ip") ||
    h.get("x-real-ip") ||
    (forwarded ? forwarded.split(",")[0].trim() : "") ||
    "unknown"
  );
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
