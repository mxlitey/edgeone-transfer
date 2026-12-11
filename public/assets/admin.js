import { $, api, formatBytes, formatDate, toast, escapeHtml } from "./common.js";

const TOKEN_KEY = "edgeone_transfer_admin_token";

const loginView = $("#loginView");
const adminView = $("#adminView");
const rows = $("#rows");
const navAuth = $("#navAuth");

const state = { page: 1, pageSize: 10, total: 0, items: [] };

// 右上角那个位置既是入口也是出口：登录后「管理」变成「退出」，
// 未登录时仍是跳到本页的普通链接。这样工具栏里就不必再放一个退出按钮——
// 同一个动作在两个地方各摆一个，只会让人猜哪个才是真的。
let loggedIn = false;

function syncNav() {
  navAuth.textContent = loggedIn ? "退出" : "管理";
  navAuth.setAttribute("href", loggedIn ? "#" : "/admin");
  navAuth.setAttribute("title", loggedIn ? "退出登录" : "进入管理后台");
}

navAuth.addEventListener("click", (event) => {
  if (!loggedIn) return;
  event.preventDefault();
  logout();
});

function token() {
  return sessionStorage.getItem(TOKEN_KEY) || "";
}

function authHeaders() {
  const value = token();
  return value ? { authorization: `Bearer ${value}` } : {};
}

$("#loginBtn").addEventListener("click", login);
$("#password").addEventListener("keydown", (e) => {
  if (e.key === "Enter") login();
});

async function login() {
  const password = $("#password").value;
  if (!password) {
    toast("请输入管理密码", "error");
    return;
  }
  const btn = $("#loginBtn");
  btn.disabled = true;
  btn.textContent = "登录中…";
  try {
    const data = await api("/api/admin/login", { method: "POST", body: { password } });
    sessionStorage.setItem(TOKEN_KEY, data.token);
    await enterAdmin();
  } catch (error) {
    toast(error.message || "登录失败", "error");
    btn.disabled = false;
    btn.textContent = "登录";
  }
}

async function enterAdmin() {
  loggedIn = true;
  syncNav();
  loginView.hidden = true;
  adminView.hidden = false;
  await loadList();
}

function logout() {
  loggedIn = false;
  syncNav();
  sessionStorage.removeItem(TOKEN_KEY);
  adminView.hidden = true;
  loginView.hidden = false;
  $("#password").value = "";
}

$("#refresh").addEventListener("click", () => loadList());
$("#prev").addEventListener("click", () => {
  if (state.page > 1) {
    state.page -= 1;
    loadList();
  }
});
$("#next").addEventListener("click", () => {
  if (state.page * state.pageSize < state.total) {
    state.page += 1;
    loadList();
  }
});
$("#statusFilter").addEventListener("change", () => {
  state.page = 1;
  loadList();
});

let searchTimer = null;
$("#search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.page = 1;
    loadList();
  }, 300);
});

async function loadList() {
  const query = new URLSearchParams({
    page: String(state.page),
    pageSize: String(state.pageSize),
  });
  const keyword = $("#search").value.trim();
  const status = $("#statusFilter").value;
  if (keyword) query.set("q", keyword);
  if (status) query.set("status", status);

  rows.innerHTML = `<tr><td colspan="7" class="empty">加载中…</td></tr>`;

  try {
    const data = await api(`/api/admin/files?${query.toString()}`, { headers: authHeaders() });
    state.items = data.items || [];
    state.total = data.total || 0;

    renderStats(data.stats);
    renderRows();
    renderPager();
  } catch (error) {
    if (error.status === 401) {
      logout();
      toast("登录已过期，请重新登录", "error");
      return;
    }
    rows.innerHTML = `<tr><td colspan="7" class="empty">${escapeHtml(error.message)}</td></tr>`;
  }
}

function renderStats(raw) {
  const stats = Array.isArray(raw) ? raw[0] : raw;
  const s = stats || {};
  // 文件总数取文件元数据表里的真实数量（内容去重后），不是分享条数
  $("#statTotal").textContent = s.files ?? s.total ?? "—";
  $("#statReady").textContent = s.ready ?? "—";
  $("#statBytes").textContent = formatBytes(s.bytes ?? 0);
  $("#statExpired").textContent = s.expired ?? "—";
}

function statusBadge(item) {
  if (item.expired && item.status !== "deleted") return `<span class="badge badge-red">已过期</span>`;
  // 徽章不再自己算条件：usable 由服务端按库里的 transfer_usable 给（就绪 + 没到期
  // + 次数没用完），这里只负责翻译成人话。自己算一遍的话，"可用"的筛选、
  // "当前可下载"的统计、这里的绿标就会各说各话。
  if (item.usable) return `<span class="badge badge-green">可用</span>`;
  // 走到这里且仍是 ready，只可能是次数用完了（过期已在上面拦掉）
  if (item.status === "ready") return `<span class="badge badge-red">已用完</span>`;
  if (item.status === "pending") return `<span class="badge badge-gray">上传中</span>`;
  if (item.status === "disabled") return `<span class="badge badge-red">已停用</span>`;
  return `<span class="badge badge-gray">${escapeHtml(item.status)}</span>`;
}

function renderRows() {
  if (state.items.length === 0) {
    rows.innerHTML = `<tr><td colspan="7" class="empty">暂无文件</td></tr>`;
    return;
  }

  rows.innerHTML = state.items
    .map((item) => {
      const options = Array.from({ length: 10 }, (_, i) => i + 1)
        .map((n) => `<option value="${n}" ${n === item.max_downloads ? "selected" : ""}>${n}</option>`)
        .join("");

      return `
        <tr data-id="${escapeHtml(item.id)}">
          <td>
            <div class="cell-name" title="${escapeHtml(item.file_name)}">${escapeHtml(item.file_name)}</div>
            <div class="cell-code">
              <a class="code-link" href="/d/${encodeURIComponent(item.code)}" target="_blank" rel="noopener" title="打开下载页">${escapeHtml(item.code)}</a>${
                item.hasPasscode
                  ? ` <span class="code-pass">${
                      item.passcode ? `提取码 ${escapeHtml(item.passcode)}` : "提取码未留存"
                    }</span>`
                  : ""
              }
            </div>
          </td>
          <td class="cell-muted">${formatBytes(item.size_bytes)}</td>
          <td class="cell-muted">${item.download_count} / ${item.max_downloads}</td>
          <td><select class="mini-select" data-action="max">${options}</select></td>
          <td class="cell-muted">${formatDate(item.expires_at)}</td>
          <td>${statusBadge(item)}</td>
          <td>
            <div class="actions">
              <button class="btn btn-danger btn-sm" data-action="delete">删除</button>
            </div>
          </td>
        </tr>`;
    })
    .join("");
}

function renderPager() {
  const totalPages = Math.max(1, Math.ceil(state.total / state.pageSize));
  $("#pagerInfo").textContent = `共 ${state.total} 条 · 第 ${state.page} / ${totalPages} 页`;
  $("#prev").disabled = state.page <= 1;
  $("#next").disabled = state.page >= totalPages;
}

rows.addEventListener("change", async (event) => {
  const select = event.target.closest('select[data-action="max"]');
  if (!select) return;
  const id = select.closest("tr").dataset.id;
  try {
    await api(`/api/admin/files/${id}`, {
      method: "PATCH",
      headers: authHeaders(),
      body: { maxDownloads: Number(select.value) },
    });
    toast("次数上限已更新", "success");
    loadList();
  } catch (error) {
    toast(error.message, "error");
    loadList();
  }
});

rows.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const tr = button.closest("tr");
  const id = tr.dataset.id;
  const item = state.items.find((entry) => entry.id === id);
  const action = button.dataset.action;

  if (action === "delete") {
    if (!confirm(`确定删除「${item?.file_name || "该文件"}」？文件本体也会一并删除，无法恢复。`)) return;
    try {
      await api(`/api/admin/files/${id}`, { method: "DELETE", headers: authHeaders() });
      toast("已删除", "success");
      loadList();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }
});

if (token()) {
  enterAdmin();
}
