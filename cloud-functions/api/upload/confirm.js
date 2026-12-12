import { getDb, rpcValue, isMissingFunction, isPermissionDenied } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { json, fail, readJson, methodNotAllowed, originOf, serverError } from "../../lib/http.js";
import { removeTransfer } from "../../lib/gc.js";

export async function onRequest(ctx) {
  const { request } = ctx;
  if (request.method !== "POST") return methodNotAllowed(["POST"]);
  return handle(ctx);
}

export async function handle({ request, env }) {
  const cfg = getConfig(env);
  const db = getDb(env);
  const body = await readJson(request);
  const code = typeof body.code === "string" ? body.code.trim() : "";

  if (!code) return fail("缺少短码");

  // 这一次读记录省不掉：确认对象存在要拿 blob_key 去问对象存储，
  // 而"库看不见对象存储"正是这条链路压不到一次往返的根因。
  const { data: row, error } = await db
    .from("transfers")
    .select("id, code, blob_key, status, created_at, expires_at, file_id")
    .eq("code", code)
    .maybeSingle();
  if (error) return serverError("confirm", error, "确认失败，请稍后重试");
  if (!row) return fail("找不到上传记录", 404);
  // 不再用上传者 IP 做硬校验：手机切基站、双栈网络、代理出口都会让同一个人的
  // init 与 confirm 来自不同 IP，一旦判错，用户看到的是"文件传完了但永远准备中"。
  // 短码是 init 响应里才发的，猜到它本身就不容易，这里以短码为准。
  // API Key 已鉴权时同理，不再比对来源 IP。
  if (row.status === "ready") {
    return json({
      ok: true,
      code,
      already: true,
      shareUrl: `${originOf(request, cfg.baseUrl)}/d/${row.code}`,
    });
  }
  if (row.status !== "pending") return fail("当前状态不可确认", 409);

  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0 || size > cfg.maxFileBytes) {
    return fail("文件大小不合法", 413);
  }

  const store = getBlobStore(env);
  const listed = await store.list({ prefix: row.blob_key, consistency: "strong" });
  const exists = (listed?.blobs || []).some((blob) => blob.key === row.blob_key);

  if (!exists) {
    const age = Date.now() - new Date(row.created_at).getTime();
    if (age > cfg.pendingTtlSeconds * 1000) {
      // 对象没落地、上传窗口也已关闭：这条记录不可能再有价值，就地回收
      await removeTransfer(db, store, row);
      return fail("上传窗口已过期，请重新发起上传", 410);
    }
    return fail("文件尚未上传完成，请稍后重试", 409);
  }

  // 转正 + 延长文件保留期，一条语句里完成（原来是两次往返）
  const confirmed = await db.rpc("confirm_upload", {
    p_code: code,
    p_size_bytes: Math.round(size),
  });
  if (confirmed.error) {
    if (isMissingFunction(confirmed.error)) return fail("服务正在升级，请稍后再试", 503);
    if (isPermissionDenied(confirmed.error)) {
      console.error(`[confirm] 库函数执行权缺失：${confirmed.error.message}`);
      return fail("数据库权限未就绪：请按 db/sql/08.sql 末尾的说明为应用角色授权", 503);
    }
    return serverError("confirm", confirmed.error, "确认失败，请稍后重试");
  }

  // not_pending 通常是并发下另一次 confirm 抢先转正了：结果一致，按成功回
  const value = rpcValue(confirmed.data);
  if (!value?.ok) {
    return json({
      ok: true,
      code,
      already: true,
      shareUrl: `${originOf(request, cfg.baseUrl)}/d/${code}`,
    });
  }

  return json({
    ok: true,
    code: row.code,
    expiresAt: row.expires_at,
    shareUrl: `${originOf(request, cfg.baseUrl)}/d/${row.code}`,
  });
}
