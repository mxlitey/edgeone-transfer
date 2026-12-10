import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";

// 去掉易混淆字符：0/O、1/l/I
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function randomCode(length = 7) {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[randomInt(0, ALPHABET.length)];
  }
  return out;
}

// 提取码固定 4 位数字，且由服务端生成。
// 为什么不让用户自定义：4 位只有 1 万种组合，用户会选 1234 / 0000 / 生日，
// 实际熵远低于理论熵；交给 randomInt 至少保证取值均匀。
export const PASSCODE_LENGTH = 4;

export function randomPasscode(length = PASSCODE_LENGTH) {
  let out = "";
  for (let i = 0; i < length; i += 1) out += String(randomInt(0, 10));
  return out;
}

// 提取码不明文落库：sha256(pepper + passcode)
export function hashCode(passcode, pepper = "") {
  return createHash("sha256").update(`${pepper}:${passcode}`).digest("hex");
}

export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function signAdminToken(secret, ttlSeconds = 12 * 3600) {
  if (!secret) throw new Error("缺少 ADMIN_PASSWORD，无法签发管理令牌");
  const payload = { sub: "admin", exp: Date.now() + ttlSeconds * 1000 };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyAdminToken(token, secret) {
  if (!token || !secret) return null;
  const idx = token.lastIndexOf(".");
  if (idx <= 0) return null;
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function requireAdmin(request, env) {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const secret = env.ADMIN_TOKEN_SECRET || env.ADMIN_PASSWORD || "";
  return verifyAdminToken(token, secret);
}
