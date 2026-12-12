import { getDb } from "../../lib/db.js";
import { getBlobStore } from "../../lib/blob.js";
import { getConfig } from "../../lib/config.js";
import { removeTransfer } from "../../lib/gc.js";
import { isUsable } from "../../lib/transfer-query.js";
import { json, fail, methodNotAllowed, serverError } from "../../lib/http.js";

export async function onRequest({ request, params, env }) {
  if (request.method !== "GET") return methodNotAllowed(["GET"]);

  const code = String(params?.code || "").trim();
  if (!code) return fail("缺少短码", 404);

  const db = getDb(env);
  const { data: row, error } = await db
    .from("transfers")
    .select(
      "id, code, blob_key, file_name, content_type, size_bytes, status, passcode_hash, max_downloads, download_count, expires_at, created_at"
    )
    .eq("code", code)
    .maybeSingle();

  if (error) return serverError("file", error, "读取失败，请稍后重试");
  if (!row || row.status === "deleted") return fail("文件不存在或已删除", 404);
  if (row.status === "disabled") return fail("该分享已被管理员停用", 410);

  // 有人打开了超时未完成的链接 → 顺手回收这条僵尸上传。
  // 下载页是最自然的清理触发点：它证明这条记录确实被人看到过。
  if (row.status === "pending") {
    const cfg = getConfig(env);
    const age = Date.now() - new Date(row.created_at).getTime();
    if (age > cfg.pendingTtlSeconds * 1000) {
      await removeTransfer(db, getBlobStore(env), row);
      return fail("上传未完成，链接已失效", 410);
    }
  }

  const expired = new Date(row.expires_at).getTime() <= Date.now();
  const remaining = Math.max(0, row.max_downloads - row.download_count);

  return json({
    code: row.code,
    status: row.status,
    fileName: row.file_name,
    contentType: row.content_type,
    size: row.size_bytes,
    needsPasscode: Boolean(row.passcode_hash),
    maxDownloads: row.max_downloads,
    remainingDownloads: remaining,
    expiresAt: row.expires_at,
    expired,
    // 与库里的 transfer_usable 同一条判定（这里只拿到一行，发不出 rpc）
    downloadable: isUsable(row),
  });
}
