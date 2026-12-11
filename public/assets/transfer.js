import { $, api, formatBytes, formatDate, toast, escapeHtml, filenameFromDisposition } from "./common.js";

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

function renderError(message) {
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
    <a class="btn btn-ghost btn-block" href="/">返回上传页</a>`;
}

// 下载按钮是否可点：过期/次数用完/未就绪一律锁死；
// 需要提取码时，没填满 4 位也锁死——空输入框配一个亮着的按钮，
// 只会让用户点一下再收一句"提取码错误"，不如一开始就灰着。
let syncDownloadButton = () => {};

function render(info) {
  const remaining = info.remainingDownloads;

  app.innerHTML = `
    <div class="dl-head">
      <div class="dl-ic">${fileIcon()}</div>
      <h2 class="dl-name">${escapeHtml(info.fileName)}</h2>
      <div class="dl-meta">
        <span>${formatBytes(info.size)}</span>
        <span>剩余 ${remaining} / ${info.maxDownloads} 次</span>
        <span>${info.expired
          ? `已于 ${formatDate(info.expiresAt)} 过期`
          : `有效期至 ${formatDate(info.expiresAt)}`}</span>
      </div>
    </div>

    ${info.needsPasscode ? `
      <div class="field">
        <label for="pc">提取码</label>
        <input id="pc" type="text" maxlength="4" autocomplete="off"
               autocapitalize="off" autocorrect="off" spellcheck="false"
               placeholder="请输入 4 位提取码">
      </div>` : ""}

    <div id="msg"></div>

    <button class="btn btn-block" id="dlBtn" disabled>
      ${info.expired ? "链接已过期" : remaining <= 0 ? "下载次数已用完" : info.status !== "ready" ? "文件准备中" : "下载文件"}
    </button>`;

  const btn = $("#dlBtn");
  const pcInput = $("#pc");
  const passcodeMissing = () => Boolean(info.needsPasscode) && (pcInput?.value.trim().length || 0) < 4;

  syncDownloadButton = () => {
    btn.disabled = !info.downloadable || passcodeMissing();
  };
  syncDownloadButton();

  // 提取码只含小写字母与数字。移动端输入法常把首字母自动大写，
  // 这里边输入边归一化，让框里显示的就是真正会被提交的值——看得见，就不会对不上。
  pcInput?.addEventListener("input", (event) => {
    const el = event.target;
    el.value = el.value.toLowerCase().replace(/[^a-z0-9]/g, "");
    syncDownloadButton();
  });

  // 填完直接回车就能下，不用再挪到按钮上
  pcInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !btn.disabled) startDownload(info);
  });

  btn.addEventListener("click", () => startDownload(info));
}

async function startDownload(info) {
  const btn = $("#dlBtn");
  const msg = $("#msg");
  const passcodeInput = $("#pc");
  const passcode = passcodeInput ? passcodeInput.value.trim().toLowerCase() : "";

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
      const failure = new Error((payload && payload.error) || `下载失败（HTTP ${response.status}）`);
      failure.data = payload;
      failure.status = response.status;
      throw failure;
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
      btn.textContent = "再次下载";
      // 提取码输过一次还留在框里，这里只是重新过一次门控条件
      syncDownloadButton();
      msg.innerHTML = `<div class="alert alert-info">还剩 ${remaining} 次下载机会</div>`;
    } else {
      btn.disabled = true;
      btn.textContent = "下载次数已用完";
      msg.innerHTML = `<div class="alert alert-info">这是最后一次下载，链接已失效。</div>`;
    }
  } catch (error) {
    btn.textContent = "下载文件";
    syncDownloadButton();
    // 扣次发生在返回流之前（并发下必须如此），所以中断也算用掉一次，不再退还
    msg.innerHTML = started
      ? `<div class="alert alert-error">下载中断，可直接重试（传输中断也计入一次下载）。</div>`
      : `<div class="alert alert-error">${escapeHtml(error.message)}</div>`;
    // 提取码错了就选中旧值，直接覆盖输入即可，不用先手动删一遍
    if (!started && error.data?.requiresPasscode) passcodeInput?.select();
  }
}

async function main() {
  if (!code) {
    renderError("链接缺少文件标识");
    return;
  }

  try {
    const info = await api(`/api/file/${encodeURIComponent(code)}`);
    render(info);
  } catch (error) {
    renderError(error.message);
  }
}

main();
