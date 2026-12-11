// 上传记录：只写本机 localStorage，不上传、不同步。
// 服务端没有这条数据，也就不存在"别人拿到你分享过什么"的问题。
import { $, formatBytes, formatDate, toast, copyText, escapeHtml } from "./common.js";

const KEY = "edgeone_transfer_history";
const LIMIT = 50;

export function shareTextOf(row) {
  const lines = [`分享内容：${row.fileName}`, `分享链接：${row.shareUrl}`];
  if (row.passcode) lines.push(`提取码：${row.passcode}`);
  return lines.join("\n");
}

export function readHistory() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter((row) => row && typeof row.code === "string" && row.code && row.shareUrl);
  } catch {
    // 无痕模式、配额满、存了脏数据：都当作没有记录，别让首页因为读历史而白屏
    return [];
  }
}

function save(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, LIMIT)));
  } catch {
    /* 写不进去就算了，功能降级为"记不住" */
  }
}

export function addRecord(record) {
  const list = readHistory().filter((row) => row.code !== record.code);
  list.unshift({ ...record, savedAt: new Date().toISOString() });
  save(list);
  renderHistory();
}

function removeRecord(code) {
  save(readHistory().filter((row) => row.code !== code));
  renderHistory();
}

function renderHistory() {
  const card = $("#historyCard");
  const body = $("#historyRows");
  if (!card || !body) return;

  const list = readHistory();
  card.hidden = list.length === 0;
  if (list.length === 0) {
    body.innerHTML = "";
    return;
  }

  $("#historyTitle").textContent = `上传记录（${list.length}）`;

  body.innerHTML = list
    .map((row) => {
      const expired = row.expiresAt ? new Date(row.expiresAt).getTime() <= Date.now() : false;
      return `
        <div class="hist-row" data-code="${escapeHtml(row.code)}">
          <div class="hist-main">
            <div class="hist-name" title="${escapeHtml(row.fileName)}">${escapeHtml(row.fileName)}</div>
            <div class="hist-meta">
              <a href="/d/${encodeURIComponent(row.code)}" target="_blank" rel="noopener"
                 title="${escapeHtml(row.shareUrl)}">${escapeHtml(row.code)}</a>
              <span>${formatBytes(Number(row.size) || 0)}</span>
              ${row.passcode ? `<span class="hist-pass">提取码 ${escapeHtml(row.passcode)}</span>` : "<span>无提取码</span>"}
              ${expired
                ? '<span class="badge badge-red">已过期</span>'
                : `<span>${row.expiresAt ? `${formatDate(row.expiresAt)} 失效` : "有效期未知"}</span>`}
            </div>
          </div>
          <div class="hist-actions">
            <button class="btn btn-ghost btn-sm" data-act="copy">复制</button>
            <button class="btn btn-ghost btn-sm" data-act="del">移除</button>
          </div>
        </div>`;
    })
    .join("");
}

export function initHistory() {
  const card = $("#historyCard");
  if (!card) return;

  $("#historyRows").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-act]");
    if (!button) return;
    const code = button.closest("[data-code]")?.dataset.code;
    const row = readHistory().find((entry) => entry.code === code);
    if (!row) return;

    if (button.dataset.act === "copy") {
      const ok = await copyText(shareTextOf(row));
      toast(ok ? "已复制，粘贴发给对方即可" : "复制失败，请手动选择文字", ok ? "success" : "error");
      return;
    }
    if (button.dataset.act === "del") {
      removeRecord(code);
      toast("已从本机记录里移除");
    }
  });

  $("#clearHistory").addEventListener("click", () => {
    if (readHistory().length === 0) return;
    if (!confirm("清空本机保存的上传记录？已发出的链接不会失效，只是这里不再显示。")) return;
    save([]);
    renderHistory();
    toast("已清空上传记录");
  });

  renderHistory();
}
