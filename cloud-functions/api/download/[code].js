import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { hashCode, normalizePasscode, isPasscodeShape } from "../../lib/security.js";
import { json, fail, readJson, getIp, methodNotAllowed } from "../../lib/http.js";
import { removeTransfer } from "../../lib/gc.js";

// 提取码的两道限流：按 IP+短码挡单点爆破，按短码整体挡换 IP 的分布式尝试。
// 4 位、32 字符集 → 1,048,576 种组合；30 次/10 分钟 = 3 次/分钟，穷举需约 243 天，
// 远超过 24 小时有效期。参数放在应用侧，方便日后调整不用改库。
const PASSCODE_IP_LIMIT = 8;
const PASSCODE_CODE_LIMIT = 30;
const PASSCODE_WINDOW = 600;

export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  return handle(ctx);
}

async function handle({ request, params, env, waitUntil }) {
  const cfg = getConfig(env);
  const db = getDb(env);
  const ip = getIp(request);
  const code = String(params?.code || "").trim();
  if (!code) return fail("缺少短码", 404);

  const body = await readJson(request);
  // 下载方输入的值；提取码本身由上传时服务端生成，这里只负责归一化后比对哈希
  const submitted = normalizePasscode(body.passcode);

  // 形状不对的输入不可能是正确提取码：直接给结论，一次查库都不花。
  // 提示语故意不说明长度和字符集——告诉对方"要 4 位、不含 0 o 1 l"等于把规则
  // 和已排除的字符一起交出去，而对方真正需要的只有一个结论：这个不对。
  if (submitted && !isPasscodeShape(submitted)) {
    return json({ error: "提取码错误", requiresPasscode: true }, 403);
  }
  const passcodeHash = submitted ? hashCode(submitted, cfg.tokenSecret) : null;

  // 主路径：一次 RPC 完成"读记录 + 校验提取码 + 两道限流 + 原子扣次"。
  // 不做多步流程兜底：函数缺失只可能是那次 create or replace 没跑，
  // 这是配置错误，应当当场暴露，而不是悄悄退回六次往返的旧路径——
  // 那条路径和这里的 SQL 逻辑重复，改了一边必然和另一边发散。
  const result = await requestDownload(db, { code, passcodeHash, ip });
  if (!result) {
    console.error("[download] 缺少数据库函数 request_download，请执行 db/schema.sql");
    return fail("服务正在升级，请稍后再试", 503);
  }
  if (!result.ok) return denyFast(result, { db, env });
  const record = result.row;

  // 从这一刻起次数已经扣掉了。此后任何一个"没送完"的结局都必须退回去，
  // 否则弱网用户会遇到最难受的一种失败：次数没了，文件也没拿到。
  const ticket = downloadTicket(db, code, waitUntil);

  const store = getBlobStore(env);
  let stream;
  try {
    stream = await store.get(record.blob_key, { type: "stream", consistency: "strong" });
  } catch (error) {
    ticket.refundIfIncomplete();
    return fail(`读取文件失败：${error.message}`, 500);
  }
  if (!stream) {
    // 对象不存在，这次下载注定失败——立刻退还，别让用户白扣一次
    ticket.refundIfIncomplete();
    return fail("文件已丢失，请联系管理员", 404);
  }

  // 把存储流包一层，唯一目的是判断它究竟有没有被读完。
  // 独立 ReadableStream 的 cancel() 会在下游放弃时被调用（关页面、断网、
  // fetch 中断），这就是那个可用的 cancel 回调；读到 done 才记为完成。
  const reader = stream.getReader();
  const payload = new ReadableStream({
    async pull(controller) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        controller.error(error);
        return;
      }
      if (chunk.done) {
        ticket.complete();
        controller.close();
        return;
      }
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      ticket.refundIfIncomplete();
      reader.cancel(reason).catch(() => {});
    },
  });

  // 双通道兜底：有的运行时只 abort request.signal 而不触发流的 cancel()，
  // 两者都指向同一个幂等退款，谁先到谁生效，不会重复退。
  if (request.signal) {
    if (request.signal.aborted) ticket.refundIfIncomplete();
    else request.signal.addEventListener("abort", () => ticket.refundIfIncomplete());
  }

  const encodedName = encodeURIComponent(record.file_name || "download");
  // 注意：若事后发生退还，这个值会偏小——头部在扣减时就已定下，
  // 无法随退还更新。宁可少报一次，也不在下载前多报。
  const remaining = Math.max(0, record.max_downloads - record.download_count);

  return new Response(payload, {
    status: 200,
    headers: {
      "content-type": record.content_type || "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodedName}`,
      "cache-control": "no-store",
      "x-downloads-remaining": String(remaining),
      "access-control-expose-headers": "content-disposition, x-downloads-remaining",
    },
  });
}

/**
 * 一次往返拿到"能不能下"的结论。
 * 返回 null 表示函数不存在（create or replace 没执行），调用方应当报错而非降级。
 */
async function requestDownload(db, { code, passcodeHash, ip }) {
  const { data, error } = await db.rpc("request_download", {
    p_code: code,
    p_passcode_hash: passcodeHash,
    p_ip: ip,
    p_ip_limit: PASSCODE_IP_LIMIT,
    p_code_limit: PASSCODE_CODE_LIMIT,
    p_window_seconds: PASSCODE_WINDOW,
  });

  if (error) {
    // PGRST202 是这个客户端对"schema 缓存里找不到该函数"的固定错误码。
    // 其余错误（网络中断、库不可用）照实记为 5xx，别伪装成 404 或"正在升级"。
    if (error.code === "PGRST202") return null;
    console.error(`[download] request_download 调用失败 ${error.code || ""}：${error.message}`);
    return { ok: false, reason: "db_error" };
  }

  // rpc 的 data 恒为数组（RETURNS json 时就是 [ {...} ]），单行取首元素
  const value = Array.isArray(data) ? data[0] : data;
  return value && typeof value === "object" ? value : null;
}

function denyFast(result, { db, env }) {
  switch (result.reason) {
    case "not_found":
      return fail("文件不存在或已删除", 404);
    case "disabled":
      return fail("该分享已被管理员停用", 410);
    case "expired":
      return fail("链接已过期", 410);
    case "exhausted":
      return fail("下载次数已用完或链接已失效", 410);
    case "need_passcode":
      return json({ error: "需要提取码", requiresPasscode: true }, 401);
    case "bad_passcode":
      return json({ error: "提取码错误", requiresPasscode: true }, 403);
    case "rate_ip":
      return fail("尝试过于频繁，请 10 分钟后再试", 429);
    case "rate_code":
      return fail("该链接的提取码尝试次数过多，请 10 分钟后再试", 429);
    case "pending":
      return handleStalePending(result, { db, env });
    case "db_error":
      return fail("服务暂时不可用，请稍后再试", 500);
    default:
      return fail("暂时无法下载，请稍后再试", 409);
  }
}

// 有人打开了超时未完成的链接 → 顺手回收这条僵尸上传。
// 下载页是最自然的清理触发点：它证明这条记录确实被人看到过。
async function handleStalePending(result, { db, env }) {
  const cfg = getConfig(env);
  const age = Date.now() - new Date(result.created_at).getTime();
  if (Number.isFinite(age) && age > cfg.pendingTtlSeconds * 1000) {
    await removeTransfer(db, getBlobStore(env), { id: result.id, blob_key: result.blob_key });
    return fail("上传未完成，链接已失效", 410);
  }
  return fail("文件正在准备中，请稍后再试", 409);
}

/**
 * 一次下载的"扣次票据"：完成则落定，未完成则退还。
 * 幂等，因为 cancel 与 signal abort 可能先后都触发。
 */
function downloadTicket(db, code, waitUntil) {
  let finished = false;
  let refunded = false;

  return {
    complete() {
      finished = true;
    },
    refundIfIncomplete() {
      if (finished || refunded) return;
      refunded = true;
      const task = (async () => {
        try {
          await db.rpc("refund_download", { p_code: code });
        } catch {
          // 退还失败就把名额让给下一次请求：用户至多损失一次机会，
          // 不会因此拿到不该拿的下载（失败的退款只会少退，不会多退）
        }
      })();
      // 响应已经返回，必须把这件"事后动作"挂到 waitUntil，
      // 否则函数一结束运行时可能直接把未完成的请求掐掉
      if (typeof waitUntil === "function") waitUntil(task);
      else void task;
    },
  };
}
