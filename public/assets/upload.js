import { $, api, formatBytes, toast, copyText, escapeHtml } from "./common.js";

const MAX_BYTES = 25 * 1024 * 1024;
const TTL_SECONDS = 24 * 3600;
const MIN_DOWNLOADS = 1;
const MAX_DOWNLOADS = 10;

const dropZone = $("#drop");
const fileInput = $("#fileInput");
const preview = $("#filePreview");
const submitBtn = $("#submit");
const progress = $("#progress");
const progressBar = progress.querySelector("i");
const panel = $("#panel");
const resultCard = $("#result");

let selectedFile = null;
let currentXhr = null;
let state = "idle"; // idle | uploading | finishing

dropZone.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  if (fileInput.files && fileInput.files[0]) pickFile(fileInput.files[0]);
});

["dragenter", "dragover"].forEach((event) => {
  dropZone.addEventListener(event, (e) => {
    e.preventDefault();
    dropZone.classList.add("over");
  });
});
["dragleave", "drop"].forEach((event) => {
  dropZone.addEventListener(event, (e) => {
    e.preventDefault();
    dropZone.classList.remove("over");
  });
});
dropZone.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) pickFile(file);
});

function pickFile(file) {
  if (file.size > MAX_BYTES) {
    toast(`文件 ${formatBytes(file.size)} 超过 25MB 上限，请压缩后再传`, "error");
    return;
  }
  if (file.size === 0) {
    toast("不能上传空文件", "error");
    return;
  }
  selectedFile = file;
  preview.innerHTML = `
    <div class="file-row">
      <div class="file-ic">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>
        </svg>
      </div>
      <div class="file-meta">
        <div class="file-name">${escapeHtml(file.name)}</div>
        <div class="file-size">${formatBytes(file.size)} · ${escapeHtml(file.type || "未知类型")}</div>
      </div>
      <button class="icon-btn" id="clearFile" title="移除">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>`;

  $("#clearFile").addEventListener("click", (e) => {
    e.stopPropagation();
    selectedFile = null;
    fileInput.value = "";
    preview.innerHTML = "";
    submitBtn.disabled = true;
  });
  submitBtn.disabled = false;
}

// 可下载次数：1 次起步，两端圆形按钮加减，脚本里只认这一个数字
const stepper = $("#stepper");
const stepValue = $("#maxDownloads");
const decBtn = $("#decMax");
const incBtn = $("#incMax");
let downloadLimit = MIN_DOWNLOADS;

function setDownloadLimit(next) {
  downloadLimit = Math.min(MAX_DOWNLOADS, Math.max(MIN_DOWNLOADS, next));
  stepValue.textContent = String(downloadLimit);
  decBtn.disabled = downloadLimit <= MIN_DOWNLOADS;
  incBtn.disabled = downloadLimit >= MAX_DOWNLOADS;
}

stepper.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-step]");
  if (!button || button.disabled) return;
  setDownloadLimit(downloadLimit + Number(button.dataset.step));
});

setDownloadLimit(MIN_DOWNLOADS);

function setProgress(ratio) {
  progressBar.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
}

function putWithProgress(url, file, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    currentXhr = xhr;
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      currentXhr = null;
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`文件上传失败（HTTP ${xhr.status}）`));
    };
    xhr.onerror = () => {
      currentXhr = null;
      reject(new Error("网络异常，文件上传失败"));
    };
    xhr.ontimeout = () => {
      currentXhr = null;
      reject(new Error("上传超时，请重试"));
    };
    xhr.onabort = () => {
      currentXhr = null;
      reject(Object.assign(new Error("已取消上传"), { aborted: true }));
    };
    xhr.send(file);
  });
}

// 通知服务端回收这次未完成的上传：删 Blob 对象与 pending 记录。
// 失败也不打扰用户——cron 兜底，但别让"清理失败"变成用户眼里的上传失败。
// 对象刚落地时，confirm 那边的可见性检查可能还读不到，重试几次比让用户重传划算
async function confirmWithRetry(code, size, attempts = 3) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await api("/api/upload/confirm", { method: "POST", body: { code, size } });
    } catch (error) {
      lastError = error;
      // 409 是"尚未就绪"、无 status 是网络错误，这两种值得再试一次；
      // 其余 4xx（403/404/413）重试也是同样的结果
      if (error.status && error.status !== 409 && error.status < 500) break;
      await new Promise((resolve) => setTimeout(resolve, 700 * (i + 1)));
    }
  }
  throw lastError || new Error("校验失败");
}

async function releaseUpload(code) {
  if (!code) return;
  try {
    await api("/api/upload/abort", { method: "POST", body: { code } });
  } catch {
    /* 忽略：定时清理会兜底 */
  }
}

function resetButton() {
  state = "idle";
  submitBtn.disabled = false;
  submitBtn.textContent = "开始上传";
  progress.hidden = true;
}

submitBtn.addEventListener("click", async () => {
  // 上传中再次点击 = 取消：中断 XHR 并回收已写的对象
  if (state === "uploading") {
    currentXhr?.abort();
    return;
  }
  if (state === "finishing" || !selectedFile) return;

  state = "uploading";
  submitBtn.textContent = "取消上传";
  progress.hidden = false;
  setProgress(0);

  const needPasscode = $("#passcode").checked;
  const maxDownloads = downloadLimit;
  const contentType = selectedFile.type || "application/octet-stream";

  let code = "";
  let uploaded = false;

  try {
    const init = await api("/api/upload/init", {
      method: "POST",
      body: {
        fileName: selectedFile.name,
        contentType,
        size: selectedFile.size,
        passcode: needPasscode,
        maxDownloads,
      },
    });
    code = init.code;

    await putWithProgress(init.uploadUrl, selectedFile, contentType, setProgress);
    uploaded = true;

    state = "finishing";
    submitBtn.disabled = true;
    submitBtn.textContent = "校验中…";

    const done = await confirmWithRetry(code, selectedFile.size);

    // 提取码由服务端生成，明文只出现在 init 响应里，confirm 不再返回
    showResult(done.shareUrl || init.shareUrl, init.passcode, maxDownloads);
  } catch (error) {
    // 对象已完整上传、只是确认失败时不要回收，重试 confirm 还能救回来
    if (!uploaded) await releaseUpload(code);

    if (error.aborted) {
      toast("已取消，未完成的文件已清理");
    } else {
      toast(error.message || "上传失败", "error");
    }
    resetButton();
  }
});

function showResult(shareUrl, passcode, maxDownloads) {
  panel.hidden = true;
  resultCard.hidden = false;

  $("#shareUrl").value = shareUrl;

  if (passcode) {
    $("#passcodeBox").hidden = false;
    $("#sharePasscode").value = passcode;
  }

  $("#resultMeta").innerHTML = `
    <span class="badge badge-blue">可下载 ${maxDownloads} 次</span>
    <span class="badge badge-gray">${TTL_SECONDS / 3600} 小时后失效</span>
    ${passcode ? '<span class="badge badge-green">已设置提取码</span>' : ""}`;

  $("#copyUrl").addEventListener("click", async () => {
    const ok = await copyText(shareUrl);
    toast(ok ? "链接已复制" : "复制失败，请手动选择", ok ? "success" : "error");
  });

  if (passcode) {
    $("#copyPasscode").addEventListener("click", async () => {
      const ok = await copyText(passcode);
      toast(ok ? "提取码已复制" : "复制失败，请手动选择", ok ? "success" : "error");
    });
  }

  $("#again").addEventListener("click", () => location.reload());
}
