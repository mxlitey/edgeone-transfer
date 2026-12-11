import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { hashCode, normalizePasscode, isPasscodeShape } from "../../lib/security.js";
import { json, fail, readJson, getIp, methodNotAllowed } from "../../lib/http.js";
import { hitRateLimit } from "../../lib/rate.js";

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

  const { data: row, error } = await db
    .from("transfers")
    .select("*")
    .eq("code", code)
    .maybeSingle();
  if (error) return fail(error.message, 500);
  if (!row || row.status === "deleted") return fail("文件不存在或已删除", 404);
  if (row.status === "pending") return fail("文件正在准备中，请稍后再试", 409);
  if (row.status === "disabled") return fail("该分享已被管理员停用", 410);
  if (new Date(row.expires_at).getTime() <= Date.now()) return fail("链接已过期", 410);

  let passcodeHash = null;
  if (row.passcode_hash) {
    if (!submitted) return json({ error: "需要提取码", requiresPasscode: true }, 401);
    // 形状不对的输入不可能是正确提取码，先按"提取码错误"拒掉，也就不会白耗限流额度。
    // 提示语故意不说明长度和字符集：告诉对方"要 4 位、不含 0 o 1 l"等于把规则
    // 和已排除的字符一起交出去，而对方真正需要的只有一个结论——这个不对。
    if (!isPasscodeShape(submitted)) {
      return json({ error: "提取码错误", requiresPasscode: true }, 403);
    }

    // 4 位、字符集 32 → 1,048,576 种组合，是纯数字（1 万）的 105 倍；但 4 位的安全
    // 边界依然在限流上，不在强度上。两道限流各管一种攻击面：
    // 按 IP+短码 8 次/10 分钟（挡单点爆破），按短码整体 30 次/10 分钟（挡换 IP 的分布式尝试）。
    // 30 次/10 分钟 = 3 次/分钟，穷举全部组合需约 243 天，远超 24 小时有效期。
    const perIp = await hitRateLimit(db, `passcode:${ip}:${code}`, 8, 600);
    if (!perIp.allowed) return fail("尝试过于频繁，请 10 分钟后再试", 429);

    const perCode = await hitRateLimit(db, `passcode:code:${code}`, 30, 600);
    if (!perCode.allowed) return fail("该链接的提取码尝试次数过多，请 10 分钟后再试", 429);

    passcodeHash = hashCode(submitted, cfg.tokenSecret);
    if (passcodeHash !== row.passcode_hash) {
      return json({ error: "提取码错误", requiresPasscode: true }, 403);
    }
  }

  // 原子扣减：判断与自增在同一条 UPDATE 里完成，并发下不会超发
  const { data: claimed, error: rpcError } = await db.rpc("claim_download", {
    p_code: code,
    p_passcode_hash: passcodeHash,
  });
  if (rpcError) return fail(rpcError.message, 500);

  const record = Array.isArray(claimed) ? claimed[0] : claimed;
  if (!record) return fail("下载次数已用完或链接已失效", 410);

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
