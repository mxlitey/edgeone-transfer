import { $, api, formatBytes, formatDate, relativeTime, toast, escapeHtml, filenameFromDisposition } from "./common.js";

const app = $("#app");

const query = new URLSearchParams(location.search);
const code = query.get("code") || codeFromPath();

function codeFromPath() {
  const parts = location.pathname.split("/").filter(Boolean);
  const last = parts[parts.length - 1] || "";
  if (!last || last === "d.html" || last === "d") return "";
  return last;
}

function fileIcon() {
  return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>
  </svg>`;
}

function renderError(message, hint = "") {
  app.innerHTML = `
    <div class="dl-head">
      <div class="dl-ic" style="background:var(--danger-soft);color:var(--danger)">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/>
        </svg>
      </div>
      <h2 class="dl-name">无法下载</h2>
    </div>
    <div class="alert alert-error">${escapeHtml(message)}</div>
    ${hint ? `<p class="hint" style="text-align:center;margin-top:14px">${escapeHtml(hint)}</p>` : ""}
    <a class="btn btn-ghost btn-block" href="/">返回上传页</a>`;
}

function render(info) {
  const remaining = info.remainingDownloads;
  const badge = info.downloadable
    ? `<span class="badge badge-green">可下载</span>`
    : info.expired
      ? `<span class="badge badge-red">已过期</span>`
      : remaining <= 0
        ? `<span class="badge badge-red">次数已用完</span>`
        : `<span class="badge badge-gray">${escapeHtml(info.status)}</span>`;

  app.innerHTML = `
    <div class="dl-head">
      <div class="dl-ic">${fileIcon()}</div>
      <h2 class="dl-name">${escapeHtml(info.fileName)}</h2>
      <div class="dl-meta">
        <span>${formatBytes(info.size)}</span>
        <span>剩余 ${remaining} / ${info.maxDownloads} 次</span>
        <span>${relativeTime(info.expiresAt)}</span>
      </div>
    </div>

    ${info.needsPasscode ? `
      <div class="field">
        <label for="pc">提取码</label>
        <input id="pc" type="text" maxlength="4" autocomplete="off"
               autocapitalize="off" autocorrect="off" spellcheck="false"
               placeholder="4 位字母或数字">
      </div>` : ""}

    <div id="msg"></div>

    ${badge ? `<div style="text-align:center;margin-top:14px">${badge}</div>` : ""}

    <button class="btn btn-block" id="dlBtn" ${info.downloadable ? "" : "disabled"}>
      ${info.expired ? "链接已过期" : remaining <= 0 ? "下载次数已用完" : info.status !== "ready" ? "文件准备中" : "下载文件"}
    </button>

    <p class="hint" style="text-align:center">到期时间：${formatDate(info.expiresAt)}</p>`;

  if (info.downloadable) {
    $("#dlBtn").addEventListener("click", () => startDownload(info));
  }

  // 提取码只含小写字母与数字。移动端输入法常把首字母自动大写，
  // 这里边输入边归一化，让框里显示的就是真正会被提交的值——看得见，就不会对不上。
  $("#pc")?.addEventListener("input", (event) => {
    const el = event.target;
    el.value = el.value.toLowerCase().replace(/[^a-z0-9]/g, "");
  });
}

async function startDownload(info) {
  const btn = $("#dlBtn");
  const msg = $("#msg");
  const passcodeInput = $("#pc");
  const passcode = passcodeInput ? passcodeInput.value.trim().toLowerCase() : "";

  // 这里只做"看起来像不像 4 位"的粗筛，避免为一个明显不成立的输入白耗服务端限流额度。
  // 具体字符集（不含 0 o 1 l）由服务端判定——前端复制一份规则迟早会和服务端分叉。
  if (info.needsPasscode && !/^[a-z0-9]{4}$/.test(passcode)) {
    msg.innerHTML = `<div class="alert alert-error">请输入 4 位提取码（小写字母或数字）</div>`;
    passcodeInput?.focus();
    return;
  }

  btn.disabled = true;
  btn.textContent = "正在下载…";
  msg.innerHTML = "";
  let started = false;

  try {
    const response = await fetch(`/api/download/${encodeURIComponent(code)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode }),
    });

    if (!response.ok) {
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      throw new Error((payload && payload.error) || `下载失败（HTTP ${response.status}）`);
    }

    // 这里之后失败，说明响应已开始、字节没读完就断了
    started = true;
    const blob = await response.blob();
    const fileName = filenameFromDisposition(response.headers.get("content-disposition")) || info.fileName;

    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);

    const left = response.headers.get("x-downloads-remaining");
    const remaining = left == null ? info.remainingDownloads - 1 : Number(left);

    toast("下载已开始", "success");
    if (remaining > 0) {
      btn.disabled = false;
      btn.textContent = "再次下载";
      msg.innerHTML = `<div class="alert alert-info">还剩 ${remaining} 次下载机会</div>`;
    } else {
      btn.disabled = true;
      btn.textContent = "下载次数已用完";
      msg.innerHTML = `<div class="alert alert-info">这是最后一次下载，链接已失效。</div>`;
    }
  } catch (error) {
    btn.disabled = false;
    btn.textContent = "下载文件";
    // 字节流中断时服务端会把这次名额退回来，所以别让用户以为自己已经损失了一次
    msg.innerHTML = started
      ? `<div class="alert alert-error">下载中断，本次不计入下载次数，可直接重试。</div>`
      : `<div class="alert alert-error">${escapeHtml(error.message)}</div>`;
  }
}

async function main() {
  if (!code) {
    renderError("链接缺少文件标识", "请确认链接是否完整。");
    return;
  }

  try {
    const info = await api(`/api/file/${encodeURIComponent(code)}`);
    render(info);
  } catch (error) {
    renderError(error.message, "文件可能已被删除、停用或链接已过期。");
  }
}

main();
