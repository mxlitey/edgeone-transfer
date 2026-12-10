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

export function originOf(request, configured) {
  if (configured) return configured;
  try {
    return new URL(request.url).origin;
  } catch {
    return "";
  }
}
