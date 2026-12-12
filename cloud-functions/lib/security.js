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

// 提取码：4 位，字符集为小写字母 + 数字，且由服务端生成。
// 长度仍是 4 位——用户要在手机上手动输入，再长就是负担；
// 但字符集换成 32 个字符后，组合数从 1 万跃到 32^4 = 1,048,576，收益全在熵上。
// 去掉 0 o 1 l 四个字符：这几个在等宽字体和手写中最容易看错，
// 而"输对了却提示错误"是最难自查的一类故障。
const PASSCODE_ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";
export const PASSCODE_LENGTH = 4;

// 为什么不让用户自定义：人会选 1234、0000、生日、手机尾号，
// 实际熵远低于理论熵；交给 randomInt 至少保证取值均匀。
export function randomPasscode(length = PASSCODE_LENGTH) {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += PASSCODE_ALPHABET[randomInt(0, PASSCODE_ALPHABET.length)];
  }
  return out;
}

// 生成侧只产出小写，输入侧统一转小写再比对：
// 不该因为对方开了 CapsLock、或复制时带了空格就判定错误。
export function normalizePasscode(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

// 形状校验：长度与字符集都对不上的输入，一定不可能是正确提取码。
// 在比对哈希之前就拒掉，既省一次哈希，也不占用对方的尝试次数。
export function isPasscodeShape(value) {
  const v = normalizePasscode(value);
  if (v.length !== PASSCODE_LENGTH) return false;
  for (const ch of v) if (!PASSCODE_ALPHABET.includes(ch)) return false;
  return true;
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
  if (!secret) throw new Error("缺少 ADMIN_TOKEN_SECRET，无法签发管理令牌");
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
  // 只认独立密钥，不回退登录密码（原因见 lib/config.js 的 tokenSecret 注释）
  const secret = env.ADMIN_TOKEN_SECRET || "";
  return verifyAdminToken(token, secret);
}
