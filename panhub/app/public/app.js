import { TrimApp } from "/app/panhub/vendor/trim-web-app.js";

const BASE = "/app/panhub";
const DAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const state = {
  providers: [],
  active: new Set(),
  paths: {},
  settings: null,
  tasks: [],
  uploads: [],
  schedules: [],
  localDirs: [],
  authorizedDirs: [],
  browse: { items: [], errors: {}, counts: {} },
  focusedProvider: null,
  search: { active: false, keyword: "", items: [], errors: {}, counts: {}, loading: false },
  selected: new Map(),
  view: "files",
  loadingBrowse: false,
  browseSeq: 0,
  modal: null,
  initialized: false,
  testMode: false,
  trimSdk: null,
  trimReady: false,
  taskRefreshBusy: false
};

class ApiError extends Error {
  constructor(message, status = 0, code = "") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function attr(value) {
  return esc(value);
}

function provider(id) {
  return state.providers.find((item) => item.id === id);
}

function providerName(id) {
  return provider(id)?.name || id;
}

function colorStyle(id) {
  return `--c:${provider(id)?.color || "#64748b"}`;
}

function formatBytes(value) {
  let bytes = Number(value) || 0;
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) { bytes /= 1024; index += 1; }
  return `${bytes >= 100 || index === 0 ? Math.round(bytes) : bytes.toFixed(bytes >= 10 ? 1 : 2)} ${units[index]}`;
}

function formatTime(value) {
  if (!value) return "—";
  let ms;
  // API timestamps such as schedule.nextRunAt and task.finishedAt are ISO
  // strings; file mtimes and lastRunAt are epoch numbers or numeric strings.
  if (typeof value === "string" && !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())) {
    ms = Date.parse(value);
  } else {
    ms = Number(value);
    if (Number.isFinite(ms) && ms > 0 && ms < 1e12) ms *= 1000;
  }
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 1) return "不到 1 秒";
  if (seconds < 60) return `${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)} 小时`;
  return `${(seconds / 86400).toFixed(1)} 天`;
}

function accountLabel(item) {
  const account = item?.account || {};
  return account.name || account.nickname || account.nickName || account.userName || account.user_name || account.email || account.mobile || "已连接";
}

function categoryLabel(item) {
  if (item.isDir) return "文件夹";
  const labels = { video: "视频", image: "图片", audio: "音频", doc: "文档", archive: "压缩包", app: "应用", code: "代码", other: "文件" };
  return labels[item.category] || "文件";
}

function fileIcon(item) {
  if (item.isDir) return { glyph: "📁", cls: "folder" };
  return ({ video: "🎬", image: "🖼️", audio: "🎵", doc: "📄", archive: "🗜️", app: "📦", code: "⌨️" }[item.category]) ? { glyph: ({ video: "🎬", image: "🖼️", audio: "🎵", doc: "📄", archive: "🗜️", app: "📦", code: "⌨️" }[item.category]), cls: "" } : { glyph: "📎", cls: "" };
}

function itemKey(item) { return `${item.provider}:${item.fid}`; }

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  $("#toastRoot").appendChild(el);
  setTimeout(() => el.remove(), kind === "bad" ? 6500 : 3800);
}

async function api(pathname, options = {}) {
  const init = { method: options.method || "GET", headers: {} };
  if (options.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  let response;
  try { response = await fetch(`${BASE}${pathname}`, init); }
  catch { throw new ApiError("无法连接 PanHub 服务，请确认应用正在运行"); }
  let payload;
  try { payload = await response.json(); } catch { throw new ApiError(`服务返回异常（HTTP ${response.status}）`, response.status); }
  if (!response.ok || !payload.ok) {
    throw new ApiError(payload?.error?.message || `请求失败（HTTP ${response.status}）`, response.status, payload?.error?.code || "");
  }
  return payload.data;
}

function setTopStatus(text, offline = false) {
  $("#topStatus").textContent = text;
  $(".top-status").classList.toggle("offline", offline);
}

/* -------------------------------------------------------------------------- */
/*                                  Providers                                 */
/* -------------------------------------------------------------------------- */

async function refreshProviders({ initial = false, silent = false, browse = false } = {}) {
  const data = await api("/api/providers");
  const previousBound = new Set(state.providers.filter((item) => item.bound).map((item) => item.id));
  state.providers = data.providers;
  for (const item of data.providers) {
    if (!state.paths[item.id]) state.paths[item.id] = [{ fid: item.rootFid, name: "根目录" }];
    if (!item.bound) state.active.delete(item.id);
    else if (initial || (!previousBound.has(item.id) && state.initialized)) state.active.add(item.id);
  }
  if (initial) state.providers.filter((item) => item.bound).forEach((item) => state.active.add(item.id));
  if (state.focusedProvider && !state.providers.some((item) => item.id === state.focusedProvider && item.bound && state.active.has(item.id))) {
    state.focusedProvider = null;
    for (const p of state.providers) state.paths[p.id] = [{ fid: p.rootFid, name: "根目录" }];
  }
  state.initialized = true;
  renderProviders();
  renderSourceFilters();
  renderPathRack();
  updateToolbar();
  const online = data.providers.filter((item) => item.online).length;
  const bound = data.providers.filter((item) => item.bound).length;
  setTopStatus(`${online}/6 服务在线 · ${bound} 个账号已连接`, !online);
  if (browse && !silent) await loadBrowse();
}

function providerStateMarkup(item) {
  if (!item.online) return `<span class="provider-state err">服务异常</span>`;
  if (!item.bound) return `<span class="provider-state">未连接</span>`;
  const tags = [];
  if (item.isBusy) tags.push(`<span class="mini-label busy">${item.pauseOnBusy ? "忙时暂停下载" : "忙时"}</span>`);
  return `<span class="provider-state ok" title="${esc(accountLabel(item))}">${esc(accountLabel(item))}</span>${tags.join("")}`;
}

function renderProviders() {
  const host = $("#providerList");
  host.innerHTML = state.providers.map((item) => {
    return `<div class="provider-card ${item.bound ? "" : "unbound"} ${item.online ? "" : "offline"}">
      <div class="provider-main">
        <span class="source-dot" style="--c:${attr(item.color)}"></span>
        <span class="provider-name">${esc(item.name)}</span>
        <button type="button" class="provider-btn" data-action="open-provider" data-provider="${attr(item.id)}">${item.bound ? "账号" : (item.online ? "连接账号" : "重试")}</button>
      </div>
      <div class="provider-meta">${providerStateMarkup(item)}</div>
    </div>`;
  }).join("");
}

function renderSourceFilters() {
  const bar = $("#sourceFilterBar");
  const host = $("#sourceFilters");
  if (!bar || !host) return;
  // The source checkboxes belong to the aggregated root view (and its
  // cross-provider search). A single-source subfolder has no mixed sources.
  const visible = state.search.active || !state.focusedProvider;
  bar.classList.toggle("hidden", !visible);
  if (!visible) return;
  if (!state.providers.length) {
    host.innerHTML = `<span class="muted small">正在读取网盘账号…</span>`;
    return;
  }
  host.innerHTML = state.providers.map((item) => {
    const checked = item.bound && state.active.has(item.id);
    const stateText = !item.online ? "离线" : (!item.bound ? "未连接" : "");
    return `<label class="source-filter-item ${item.bound ? "" : "is-disabled"}" title="${attr(item.bound ? `勾选后在聚合根目录显示 ${item.name}` : `连接 ${item.name} 后即可勾选`)}">
      <input type="checkbox" data-action="toggle-provider" data-provider="${attr(item.id)}" aria-label="显示 ${attr(item.name)}" ${checked ? "checked" : ""} ${item.bound ? "" : "disabled"}>
      <span class="source-dot" style="--c:${attr(item.color)}"></span><span>${esc(item.name)}</span>${stateText ? `<span class="source-filter-state">${stateText}</span>` : ""}
    </label>`;
  }).join("");
}

function activeProviders() {
  return state.providers.filter((item) => item.bound && state.active.has(item.id));
}

function renderPathRack() {
  const host = $("#pathRack");
  $("#btnMixedRoot")?.classList.toggle("hidden", !state.focusedProvider || state.search.active);
  // The aggregate home is a pure multi-source root view: no breadcrumb rows.
  // Only a single-source subfolder keeps the breadcrumb and return control.
  if (state.search.active || !state.focusedProvider) {
    host.classList.add("hidden");
    host.innerHTML = "";
    return;
  }
  const active = activeProviders();
  if (!active.length) {
    state.focusedProvider = null;
    renderPathRack();
    renderSourceFilters();
    return;
  }
  const item = active.find((candidate) => candidate.id === state.focusedProvider);
  if (!item) {
    state.focusedProvider = null;
    for (const p of state.providers) state.paths[p.id] = [{ fid: p.rootFid, name: "根目录" }];
    renderPathRack();
    renderSourceFilters();
    return;
  }
  const crumbs = state.paths[item.id] || [{ fid: item.rootFid, name: "根目录" }];
  const parts = crumbs.map((crumb, index) => {
    const sep = index ? `<span class="path-sep">›</span>` : "";
    return `${sep}<button class="path-crumb" data-action="jump-path" data-provider="${attr(item.id)}" data-index="${index}" title="${attr(crumb.name)}">${esc(crumb.name)}</button>`;
  }).join("");
  host.classList.remove("hidden");
  host.innerHTML = `<div class="path-row"><span class="source-dot" style="--c:${attr(item.color)}"></span><span class="provider-name">${esc(item.name)}</span><span class="path-crumbs">${parts}</span></div>`;
}

/* -------------------------------------------------------------------------- */
/*                                   Browser                                  */
/* -------------------------------------------------------------------------- */

async function loadBrowse() {
  state.selected.clear();
  // The current folder of one provider can change without changing the
  // selected-provider set, so refresh its breadcrumb on every browse.
  renderPathRack();
  state.browseSeq += 1;
  const seq = state.browseSeq;
  const ids = state.focusedProvider ? [state.focusedProvider] : [...state.active];
  if (!ids.length) {
    state.browse = { items: [], errors: {}, counts: {} };
    renderFiles();
    return;
  }
  state.loadingBrowse = true;
  renderFiles();
  try {
    const paths = {};
    for (const id of ids) {
      const crumbs = state.paths[id] || [{ fid: provider(id)?.rootFid }];
      paths[id] = crumbs[crumbs.length - 1].fid;
    }
    const data = await api("/api/browse", { method: "POST", body: { providers: ids, paths } });
    if (seq !== state.browseSeq) return;
    state.browse = data;
  } catch (error) {
    if (seq !== state.browseSeq) return;
    state.browse = { items: [], errors: {}, counts: {} };
    toast(error.message, "bad");
  } finally {
    if (seq === state.browseSeq) {
      state.loadingBrowse = false;
      renderFiles();
    }
  }
}

async function loadSearch(keyword) {
  const query = String(keyword ?? "").trim();
  if (!query) { clearSearch(); return; }
  state.search.active = true;
  state.search.keyword = query.slice(0, 100);
  state.search.loading = true;
  state.search.items = [];
  state.search.errors = {};
  state.search.counts = {};
  state.searchSeq = (state.searchSeq || 0) + 1;
  const seq = state.searchSeq;
  state.selected.clear();
  renderSourceFilters();
  renderPathRack();
  renderFiles();
  const ids = activeProviders().map((item) => item.id);
  try {
    const data = await api("/api/search", { method: "POST", body: { providers: ids, keyword: state.search.keyword } });
    if (seq !== state.searchSeq) return;
    state.search.items = data.items || [];
    state.search.errors = data.errors || {};
    state.search.counts = data.counts || {};
  } catch (error) {
    if (seq !== state.searchSeq) return;
    state.search.items = [];
    state.search.errors = { _global: error.message };
    state.searchError = error.message;
  } finally {
    if (seq === state.searchSeq) {
      state.search.loading = false;
      renderFiles();
    }
  }
}

function clearSearch() {
  state.search.active = false;
  state.search.loading = false;
  state.search.keyword = "";
  state.search.items = [];
  state.search.errors = {};
  state.searchSeq = (state.searchSeq || 0) + 1;
  state.selected.clear();
  const input = $("#searchInput");
  if (input) input.value = "";
  renderSourceFilters();
  renderPathRack();
  renderFiles();
}

function visibleItems() {
  const source = state.search.active ? state.search.items : state.browse.items;
  return source.filter((item) => state.active.has(item.provider));
}

function updateToolbar() {
  const items = visibleItems();
  const chosen = [...state.selected.values()];
  const filesChosen = chosen.filter((item) => !item.isDir);
  const active = state.focusedProvider ? [provider(state.focusedProvider)].filter((item) => item?.bound) : activeProviders();
  const inSearch = state.search.active;
  $("#btnDownloadNas").disabled = chosen.length === 0;
  $("#btnDownloadBrowser").disabled = filesChosen.length === 0;
  $("#btnNewFolder").disabled = inSearch || active.length !== 1;
  $("#btnUpload").disabled = inSearch || active.length === 0;
  $("#btnScheduleCurrent").disabled = inSearch || active.length !== 1;
  $("#selectionCount").textContent = chosen.length ? `已选择 ${chosen.length} 项（${filesChosen.length} 个文件）` : "未选择项目";
  if (!filesChosen.length && chosen.length) $("#btnDownloadBrowser").title = "浏览器下载仅支持文件，文件夹请下载到 NAS";
  else $("#btnDownloadBrowser").removeAttribute("title");
  const allCheckbox = $("#selectAll");
  const visible = items.filter((item) => state.active.has(item.provider));
  allCheckbox.checked = visible.length > 0 && visible.every((item) => state.selected.has(itemKey(item)));
  allCheckbox.indeterminate = visible.some((item) => state.selected.has(itemKey(item))) && !allCheckbox.checked;
}

function renderFiles() {
  const tbody = $("#fileRows");
  const empty = $("#fileEmpty");
  const errorBox = $("#browseErrors");
  const items = visibleItems();
  const errors = state.search.active ? (state.search.errors || {}) : (state.browse.errors || {});
  const messages = [];
  for (const item of state.providers) {
    if (state.active.has(item.id) && errors[item.id]) messages.push(`${item.name}：${errors[item.id]}`);
  }
  if (errors._global) messages.push(errors._global);
  errorBox.classList.toggle("hidden", !messages.length);
  errorBox.innerHTML = messages.map(esc).join("<br>");
  const loading = state.search.active ? state.search.loading : state.loadingBrowse;
  if (loading) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="loading-row">${state.search.active ? "正在跨网盘搜索…" : "正在读取各个网盘…"}</div></td></tr>`;
    empty.classList.add("hidden");
    updateToolbar();
    return;
  }
  tbody.innerHTML = items.map((item, index) => {
    const key = itemKey(item);
    const chosen = state.selected.has(key);
    const icon = fileIcon(item);
    const searchFolder = state.search.active && item.isDir;
    const nameControl = searchFolder
      ? `<span class="file-name folder" title="${attr(item.name)}">${esc(item.name)}</span>`
      : `<button type="button" class="file-name ${item.isDir ? "folder" : ""}" data-action="${item.isDir ? "enter-folder" : "browser-one"}" data-key="${attr(encodeURIComponent(key))}" title="${attr(item.name)}">${esc(item.name)}</button>`;
    const subline = state.search.active && item.pathText ? `<span class="file-sub" title="${attr(item.pathText)}">${esc(item.pathText)}</span>` : "";
    return `<tr data-index="${index}" class="${chosen ? "selected" : ""}">
      <td class="col-check"><input type="checkbox" data-action="toggle-item" data-key="${attr(encodeURIComponent(key))}" aria-label="选择 ${attr(item.name)}" ${chosen ? "checked" : ""}></td>
      <td><div class="file-name-cell"><span class="file-icon ${icon.cls}" aria-hidden="true">${icon.glyph}</span><div style="min-width:0">${nameControl}${subline}</div></div></td>
      <td><span class="source-badge" style="--c:${attr(provider(item.provider)?.color || "#64748b")}"><span class="source-dot" style="--c:${attr(provider(item.provider)?.color || "#64748b")}"></span>${esc(provider(item.provider)?.name || item.provider)}</span></td>
      <td><span class="kind-label">${esc(categoryLabel(item))}</span></td>
      <td class="size-cell">${item.isDir ? "—" : formatBytes(item.size)}</td>
      <td class="time-cell hide-sm">${formatTime(item.mtime)}</td>
      <td><div class="row-actions"><button type="button" class="row-btn" data-action="rename-item" data-key="${attr(encodeURIComponent(key))}">重命名</button><button type="button" class="row-btn danger" data-action="delete-item" data-key="${attr(encodeURIComponent(key))}">删除</button></div></td>
    </tr>`;
  }).join("");
  if (!items.length) {
    empty.innerHTML = state.search.active
      ? `<div class="empty-icon">🔎</div><strong>没有找到匹配“${esc(state.search.keyword)}”的文件</strong>`
      : `<div class="empty-icon">☁️</div><strong>这里暂时没有可见文件</strong>`;
    empty.classList.remove("hidden");
  } else empty.classList.add("hidden");
  updateToolbar();
}

function findVisibleByKey(encoded) {
  let key;
  try { key = decodeURIComponent(encoded); } catch { key = encoded; }
  return (state.search.active ? state.search.items : state.browse.items).find((item) => itemKey(item) === key) || null;
}

async function enterFolder(item) {
  if (state.search.active) return;
  const crumbs = state.paths[item.provider];
  if (!item.isDir || !crumbs) return;
  if (state.focusedProvider && state.focusedProvider !== item.provider) return;
  if (!state.focusedProvider) state.focusedProvider = item.provider;
  renderSourceFilters();
  crumbs.push({ fid: item.fid, name: item.name });
  await loadBrowse();
}

async function jumpPath(providerId, index) {
  if (state.focusedProvider) {
    if (providerId !== state.focusedProvider) return;
    if (index === 0) { await goMixedRoot(); return; }
  }
  const crumbs = state.paths[providerId];
  if (!crumbs || index < 0 || index >= crumbs.length) return;
  state.paths[providerId] = crumbs.slice(0, index + 1);
  await loadBrowse();
}

async function goMixedRoot() {
  state.focusedProvider = null;
  for (const p of state.providers) state.paths[p.id] = [{ fid: p.rootFid, name: "根目录" }];
  renderSourceFilters();
  await loadBrowse();
}

function browserDownloadOne(item) {
  if (!item || item.isDir) { toast("浏览器下载只支持单个文件，文件夹请使用“下载到 NAS”", "bad"); return; }
  const query = new URLSearchParams({ provider: item.provider, fid: item.fid, name: item.name });
  const anchor = document.createElement("a");
  anchor.href = `${BASE}/api/browser-download?${query}`;
  anchor.download = item.name;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  setTimeout(() => anchor.remove(), 1000);
}

/* -------------------------------------------------------------------------- */
/*                                    Tasks                                   */
/* -------------------------------------------------------------------------- */

function taskStateLabel(task) {
  return task.stateLabel || ({ queued: "等待中", running: "下载中", scanning: "扫描目录", paused: "已暂停", paused_busy: "忙时自动暂停", success: "已完成", failed: "失败", canceled: "已取消", interrupted: "已中断" }[task.state] || task.state);
}

async function refreshTasks() {
  if (state.taskRefreshBusy) return;
  state.taskRefreshBusy = true;
  try {
    const [data, uploads] = await Promise.all([api("/api/tasks"), api("/api/uploads")]);
    state.tasks = data.tasks || [];
    state.uploads = uploads.items || [];
    const active = state.tasks.filter((task) => ["queued", "running", "scanning"].includes(task.state)).length;
    $("#taskBadge").textContent = String(active);
    $("#taskBadge").classList.toggle("hidden", active === 0);
    if (state.view === "tasks") { renderTasks(); renderUploads(); }
  } catch (error) {
    if (!silentTaskErrors) console.warn("refresh tasks", error);
  } finally { state.taskRefreshBusy = false; }
}
let silentTaskErrors = true;

function progressCaption(task) {
  const total = Number(task.totalBytes) || 0;
  const current = Number(task.bytesDone) || 0;
  if (task.state === "queued" || task.state === "paused_busy" && task.phase === "pending") return task.state === "paused_busy" ? "当前为忙时，将在闲时自动恢复" : "等待下载队列";
  if (task.state === "scanning" || task.phase === "scanning") return "正在读取目录结构…";
  if (task.state === "success") return `${task.fileCount || task.files?.length || (task.skippedFiles || 0)} 个文件已同步${task.skippedFiles ? `（跳过未变化 ${task.skippedFiles} 个）` : ""}`;
  return `${formatBytes(current)} / ${formatBytes(total)} · ${task.percent || 0}%`;
}

function renderTasks() {
  const host = $("#taskList");
  if (!state.tasks.length) {
    host.innerHTML = `<div class="empty-card">还没有下载任务</div>`;
    return;
  }
  host.innerHTML = state.tasks.map((task) => {
    const bad = task.state === "failed";
    const p = provider(task.provider);
    const buttons = [];
    if (["running", "scanning", "queued"].includes(task.state)) buttons.push(`<button type="button" class="btn small" data-action="task-action" data-id="${attr(task.id)}" data-op="pause">暂停</button>`);
    if (["paused", "paused_busy", "failed", "interrupted"].includes(task.state)) buttons.push(`<button type="button" class="btn small" data-action="task-action" data-id="${attr(task.id)}" data-op="resume">${task.state === "failed" || task.state === "interrupted" ? "重试" : "继续"}</button>`);
    if (!["running", "scanning", "queued"].includes(task.state)) buttons.push(`<button type="button" class="btn small ghost" data-action="task-action" data-id="${attr(task.id)}" data-op="restart">重新开始</button>`);
    buttons.push(`<button type="button" class="btn small ghost danger" data-action="task-action" data-id="${attr(task.id)}" data-op="delete">删除</button>`);
    const percent = Math.max(0, Math.min(100, Number(task.percent) || 0));
    return `<article class="task-card" data-task="${attr(task.id)}">
      <div class="task-top">
        <div class="task-title-line"><span class="source-dot" style="--c:${attr(p?.color || "#64748b")}"></span><div class="task-title">${esc(task.title)}</div></div>
        <span class="state-pill ${attr(task.state)}">${esc(taskStateLabel(task))}</span>
      </div>
      <div class="task-meta">
        <span>${esc(p?.name || task.provider)}</span><span>·</span><span>${task.kind === "sync" ? "自动更新（增量）" : "手动下载"}</span><span>·</span><span>保存到 ${esc(task.targetLabel || "已授权的 NAS 目录")}</span>
        ${task.pauseReason === "busy" ? "<span>·</span><span>忙时暂停，闲时自动继续</span>" : ""}
      </div>
      <div class="task-progress ${attr(task.state)}"><div style="width:${percent}%"></div></div>
      <div class="progress-caption"><span>${esc(progressCaption(task))}</span><span>${esc(taskStateLabel(task))}${task.finishedAt ? ` · ${formatTime(task.finishedAt)}` : ""}</span></div>
      ${task.error ? `<div class="task-error">${esc(task.error)}</div>` : ""}
      <div class="task-actions">${buttons.join("")}</div>
    </article>`;
  }).join("");
}

function renderUploads() {
  const host = $("#uploadList");
  if (!state.uploads.length) {
    host.innerHTML = `<div class="empty-card">暂无上传任务</div>`;
    return;
  }
  host.innerHTML = state.uploads.map((task) => {
    const p = provider(task.provider);
    const percent = Math.max(0, Math.min(100, Number(task.progress?.percent) || 0));
    const stateText = ({ queued: "等待中", running: "上传中", success: "已完成", failed: "失败", canceled: "已取消", interrupted: "已中断" }[task.state] || task.state);
    const actions = [];
    if (["running", "queued"].includes(task.state)) actions.push(`<button type="button" class="btn small" data-action="upload-action" data-provider="${attr(task.provider)}" data-id="${attr(task.id)}" data-op="cancel">暂停/取消</button>`);
    if (["failed", "interrupted"].includes(task.state)) actions.push(`<button type="button" class="btn small" data-action="upload-action" data-provider="${attr(task.provider)}" data-id="${attr(task.id)}" data-op="resume">重试</button>`);
    if (["success", "failed", "canceled"].includes(task.state)) actions.push(`<button type="button" class="btn small ghost danger" data-action="upload-action" data-provider="${attr(task.provider)}" data-id="${attr(task.id)}" data-op="delete">删除记录</button>`);
    return `<article class="task-card">
      <div class="task-top"><div class="task-title-line"><span class="source-dot" style="--c:${attr(p?.color || "#64748b")}"></span><div class="task-title">${esc(task.title || "上传文件")}</div></div><span class="state-pill ${attr(task.state)}">${esc(stateText)}</span></div>
      <div class="task-meta"><span>${esc(p?.name || task.provider)}</span><span>·</span><span>${formatBytes(task.progress?.current || 0)} / ${formatBytes(task.progress?.total || 0)}</span></div>
      <div class="task-progress ${task.state === "failed" ? "failed" : task.state === "success" ? "success" : ""}"><div style="width:${percent}%"></div></div>
      ${task.error ? `<div class="task-error">${esc(task.error)}</div>` : ""}
      ${actions.length ? `<div class="task-actions">${actions.join("")}</div>` : ""}
    </article>`;
  }).join("");
}

async function taskAction(id, op) {
  if (op === "delete" && !confirm("删除这个下载任务记录？已下载到 NAS 的文件会保留。")) return;
  if (op === "restart" && !confirm("重新开始会重新下载该任务中的文件，覆盖已完成的同名文件。继续？")) return;
  try {
    if (op === "delete") await api(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
    else await api(`/api/tasks/${encodeURIComponent(id)}/${op}`, { method: "POST", body: {} });
    await refreshTasks();
    toast(op === "pause" ? "任务已暂停" : op === "resume" ? "任务已进入队列" : op === "restart" ? "任务已重新开始" : "任务已删除", "ok");
  } catch (error) { toast(error.message, "bad"); }
}

/* -------------------------------------------------------------------------- */
/*                              Download upload modals                        */
/* -------------------------------------------------------------------------- */

function openModal({ title, subtitle = "", body = "", footer = "", wide = false, type = "generic" }) {
  closeModal();
  state.modal = { type };
  $("#modalRoot").innerHTML = `<div class="modal-backdrop" data-action="backdrop-close"><div class="modal ${wide ? "wide" : ""}" role="dialog" aria-modal="true">
    <div class="modal-header"><div><h2 class="modal-title">${esc(title)}</h2>${subtitle ? `<p class="modal-sub">${esc(subtitle)}</p>` : ""}</div><button type="button" class="modal-close" aria-label="关闭" data-action="close-modal">×</button></div>
    <div class="modal-body">${body}</div>${footer ? `<div class="modal-footer">${footer}</div>` : ""}
  </div></div>`;
}

function closeModal() {
  if (state.modal?.timer) clearInterval(state.modal.timer);
  state.modal = null;
  $("#modalRoot").innerHTML = "";
}

function randomAuthState() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

async function ensureTrimSdk() {
  if (state.testMode) return null;
  if (state.trimSdk) return state.trimSdk;
  const sdk = new TrimApp({ appName: "panhub" });
  try { await sdk.ready(); } catch {}
  state.trimSdk = sdk;
  return sdk;
}

async function refreshAuthorizedDirs(force = false, matchRaw = "") {
  const query = new URLSearchParams();
  if (force) query.set("refresh", "1");
  if (matchRaw) query.set("match", matchRaw);
  const data = await api(`/api/authorized-dirs${query.toString() ? `?${query}` : ""}`);
  state.authorizedDirs = data.dirs || [];
  return data;
}

function waitForDirectoryAuth(expectedState, openWindow, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let channel = null;
    const cleanup = () => {
      window.removeEventListener("message", onWindowMessage);
      if (channel) { try { channel.close(); } catch {} channel = null; }
      if (timer) clearTimeout(timer);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (result?.state !== expectedState) return reject(new Error("授权回调状态校验失败，请重试"));
      if (result?.status === "success" && ["pickUserFile", "pickSharedFile"].includes(result?.method)) return resolve(result);
      if (result?.status === "cancel") return reject(new Error("已取消目录授权"));
      const denied = result?.error === "access_denied";
      reject(new Error(denied ? "你拒绝或无权授权该目录" : "目录授权未完成"));
    };
    const onWindowMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "panhub:auth-result") return;
      finish(event.data.result || {});
    };
    window.addEventListener("message", onWindowMessage);
    if ("BroadcastChannel" in window) {
      channel = new BroadcastChannel("panhub-auth");
      channel.addEventListener("message", (event) => {
        if (event.data?.type === "panhub:auth-result") finish(event.data.result || {});
      });
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true; cleanup();
      reject(new Error("等待系统目录授权超时。请回到 PanHub 点击“刷新授权目录”同步结果，或重试选择。"));
    }, timeoutMs);
    Promise.resolve().then(openWindow).catch((error) => {
      if (settled) return;
      settled = true; cleanup(); reject(error);
    });
  });
}

async function pickNasDirectory() {
  if (state.testMode) {
    if (!window.__PANHUB_TEST_DIR__) throw new Error("当前测试页没有注入测试目录");
    const result = await api("/api/test/authorize-dir", { method: "POST", body: { path: window.__PANHUB_TEST_DIR__ } });
    state.authorizedDirs = result.dirs || [];
    return result.dir?.id || "";
  }
  const sdk = await ensureTrimSdk();
  const authState = randomAuthState();
  localStorage.setItem("panhub.auth.state", authState);
  let rawPath = "";
  try {
    const params = {
      title: "选择 PanHub 系统目录", okText: "授权并选择",
      sidebarGroup: ["myFiles", "otherShare", "external", "remote", "favorites", "team"], creatable: true
    };
    if (sdk.isStandaloneWeb) {
      const result = await waitForDirectoryAuth(authState, () => sdk.openAppAuth("pickSharedFile", {
        appName: "panhub", ...params,
        redirectUri: `${BASE}/auth-callback.html`, state: authState
      }, { target: "_blank", features: "width=760,height=640" }));
      rawPath = Array.isArray(result.path) ? result.path[0] || "" : "";
    } else {
      const result = await sdk.pickSharedFile(params);
      if (result && Number(result.code) !== 0) throw new Error(result.msg || "目录授权失败");
      rawPath = result?.data?.[0] || "";
    }
    if (!rawPath) throw new Error("未选择系统目录");
  } finally {
    localStorage.removeItem("panhub.auth.state");
  }
  let refreshed = await refreshAuthorizedDirs(true, rawPath);
  if (!refreshed.matchedId) {
    await new Promise((resolve) => setTimeout(resolve, 450));
    refreshed = await refreshAuthorizedDirs(true, rawPath);
  }
  return refreshed.matchedId || "";
}

function targetOptionsHtml(selectedId = "", allowEmpty = false) {
  const options = [`<option value="">${allowEmpty ? "未设置默认目录（下载时选择）" : "请选择已授权且可写的系统目录"}</option>`];
  for (const dir of state.authorizedDirs) {
    options.push(`<option value="${attr(dir.id)}" ${dir.id === selectedId && dir.writable ? "selected" : ""} ${dir.writable ? "" : "disabled"}>${esc(dir.label)}${dir.writable ? "" : "（当前用户不可写或需重新授权）"}</option>`);
  }
  return options.join("");
}

function targetPickerMarkup({ selectId, selectedId = "", allowEmpty = false }) {
  return `<div class="target-picker"><select id="${attr(selectId)}" class="input" data-target-select="1" data-allow-empty="${allowEmpty ? "1" : "0"}">${targetOptionsHtml(selectedId, allowEmpty)}</select><button type="button" class="btn" data-action="pick-nas-dir" data-select="${attr(selectId)}" title="打开 fnOS 目录选择器，新增一个系统目录授权">新增目录授权…</button><button type="button" class="btn ghost" data-action="refresh-nas-dirs" title="如果已在新的系统窗口中完成授权，可点此同步">刷新授权目录</button></div><div class="target-help" id="${attr(selectId)}-status"></div>`;
}

function updateTargetSelect(selectId, selectedId = "") {
  const select = document.getElementById(selectId);
  if (!select) return;
  select.innerHTML = targetOptionsHtml(selectedId, select.dataset.allowEmpty === "1");
  if (selectedId) select.value = selectedId;
  const status = document.getElementById(`${selectId}-status`);
  if (status) {
    const selected = state.authorizedDirs.find((dir) => dir.id === select.value);
    status.textContent = selected ? `保存到：${selected.label}` : (state.authorizedDirs.length ? "请从下拉选择已授权目录；“新增目录授权…”用于添加新目录" : "尚未授权系统目录，请点击“新增目录授权…”");
  }
  const submit = document.querySelector(`button[form="${select.form?.id || ""}"]`);
  if (submit && select.id === "download-target") submit.disabled = !select.value;
}

async function refreshDirectoryAndResetSelect(selectId, activeButton = null) {
  if (activeButton) activeButton.disabled = true;
  try {
    const refreshed = await refreshAuthorizedDirs(true);
    const select = document.getElementById(selectId);
    const selected = refreshed.matchedId || select?.value || "";
    updateTargetSelect(selectId, selected);
    toast(`已同步 ${refreshed.dirs.length} 个授权目录`, "ok");
    return refreshed;
  } catch (error) { toast(error.message, "bad"); return null; }
  finally { if (activeButton) activeButton.disabled = false; }
}

function downloadItemsSummary(items) {
  const counts = {};
  for (const item of items) counts[item.provider] = (counts[item.provider] || 0) + 1;
  return Object.entries(counts).map(([id, count]) => `${providerName(id)} ${count} 项`).join("、");
}

async function openDownloadNasModal() {
  const items = [...state.selected.values()];
  if (!items.length) return;
  let dirError = "";
  try { await refreshAuthorizedDirs(true); } catch (error) { dirError = error.message; }
  // Deliberately no pre-selected target: every download asks the user to
  // choose (or pick & authorize) a NAS directory for this batch.
  const preferred = "";
  const body = `<form id="download-form">
    <div class="form-row"><label>已选内容</label><div class="hint">${esc(downloadItemsSummary(items))}</div><ul class="summary-list">${items.slice(0, 12).map((item) => `<li><span class="source-dot" style="--c:${attr(provider(item.provider)?.color || "#64748b")}"></span><span class="name">${esc(item.name)}</span><span class="muted small">${item.isDir ? "文件夹" : formatBytes(item.size)}</span></li>`).join("")}${items.length > 12 ? `<li class="muted">…另外 ${items.length - 12} 项</li>` : ""}</ul></div>
    <div class="form-row"><label for="download-target">保存到 NAS 的位置</label>${dirError ? `<div class="notice">${esc(dirError)}</div>` : ""}${targetPickerMarkup({ selectId: "download-target", selectedId: preferred })}</div>
  </form>`;
  openModal({
    title: "下载到 NAS", subtitle: `为 ${items.length} 个选中项目创建后台下载任务`,
    body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" type="submit" form="download-form">创建下载任务</button>`, type: "download"
  });
  updateTargetSelect("download-target", preferred);
  const submit = document.querySelector('button[form="download-form"]');
  if (submit) submit.disabled = !$("#download-target").value;
}

async function downloadToNas(items, targetId) {
  if (!targetId) throw new Error("请选择已授权且可写的 NAS 保存目录");
  const result = await api("/api/tasks/download", { method: "POST", body: { items: items.map((item) => ({ provider: item.provider, fid: item.fid, name: item.name, isDir: item.isDir, size: item.size, mtime: item.mtime })), targetId } });
  closeModal();
  toast(`已创建 ${result.tasks.length} 个下载任务`, "ok");
  await refreshTasks();
  switchView("tasks");
}

function browserDownloadSelected() {
  const files = [...state.selected.values()].filter((item) => !item.isDir);
  if (!files.length) { toast("所选项目中没有可直接在浏览器下载的文件", "bad"); return; }
  files.forEach((item, index) => setTimeout(() => browserDownloadOne(item), index * 180));
}

function boundProviders() { return state.providers.filter((item) => item.bound); }

function currentPathLabel(id) {
  return (state.paths[id] || [{ name: "根目录" }]).map((item) => item.name).join(" / ");
}

async function openUploadModal(presetProvider = "") {
  const bound = state.focusedProvider
    ? activeProviders().filter((item) => item.id === state.focusedProvider)
    : activeProviders();
  if (!bound.length) { toast("请先在左侧勾选一个已连接网盘", "bad"); return; }
  let selected = presetProvider || bound[0].id;
  if (!bound.some((item) => item.id === selected)) selected = bound[0].id;
  const options = bound.map((item) => `<option value="${attr(item.id)}" ${item.id === selected ? "selected" : ""}>${esc(item.name)} · ${esc(currentPathLabel(item.id))}</option>`).join("");
  const body = `<form id="upload-form">
    <div class="form-row"><label for="upload-provider">目标网盘与当前目录</label><select id="upload-provider" name="provider" class="input">${options}</select></div>
    <div class="form-row"><label>选择本地文件（可多选，单个文件依次上传）</label><div class="upload-drop"><input id="upload-files" name="files" type="file" multiple></div></div>
    <div class="form-row"><label class="toggle-label"><input type="checkbox" id="upload-go-tasks" checked> 上传后打开任务页查看状态</label></div>
    <div id="upload-progress" class="upload-progress"></div>
  </form>`;
  openModal({ title: "上传文件到网盘", subtitle: "浏览器会先流式传到 NAS 临时区，再由网盘后台任务上传", body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" type="submit" form="upload-form" id="upload-submit">开始上传</button>`, type: "upload" });
}

async function submitUploadForm(form) {
  const input = $("#upload-files", form);
  const files = Array.from(input.files || []);
  const providerId = $("#upload-provider", form).value;
  const box = $("#upload-progress");
  const submit = $("#upload-submit");
  if (!files.length) { box.textContent = "请先选择至少一个文件。"; return; }
  submit.disabled = true;
  const errors = [];
  const successes = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    box.textContent = `正在上传 ${index + 1}/${files.length}：${file.name}（${formatBytes(file.size)}）…`;
    try {
      const path = state.paths[providerId][state.paths[providerId].length - 1];
      const query = new URLSearchParams({ provider: providerId, parentFid: path.fid, name: file.name });
      const response = await fetch(`${BASE}/api/upload?${query}`, { method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
      let payload;
      try { payload = await response.json(); } catch { throw new Error(`服务返回异常（HTTP ${response.status}）`); }
      if (!response.ok || !payload.ok) throw new Error(payload?.error?.message || `上传提交失败（HTTP ${response.status}）`);
      successes.push(file.name);
    } catch (error) { errors.push(`${file.name}：${error.message}`); }
  }
  submit.disabled = false;
  box.innerHTML = `已提交 ${successes.length}/${files.length} 个文件。${errors.length ? `<br><span style="color:var(--danger)">${esc(errors.join("；"))}</span>` : ""}`;
  if (successes.length) {
    toast(`${successes.length} 个文件已进入上传队列`, "ok");
    await refreshTasks();
    if ($("#upload-go-tasks", form)?.checked) {
      setTimeout(() => { closeModal(); switchView("tasks"); }, 550);
    } else input.value = "";
  }
  if (errors.length && !successes.length) toast(errors[0], "bad");
}

/* -------------------------------------------------------------------------- */
/*                         File operations & provider login                    */
/* -------------------------------------------------------------------------- */

function openNewFolderModal() {
  if (state.search.active) { toast("搜索状态下不能新建文件夹，请先清除搜索", "bad"); return; }
  const active = state.focusedProvider ? activeProviders().filter((item) => item.id === state.focusedProvider) : activeProviders();
  if (active.length !== 1) { toast("请先在左侧只勾选一个网盘，再新建文件夹", "bad"); return; }
  const p = active[0];
  const body = `<form id="folder-form"><input type="hidden" name="provider" value="${attr(p.id)}"><input type="hidden" name="parentFid" value="${attr(state.paths[p.id].at(-1).fid)}">
    <div class="form-row"><label>位置</label><div class="hint">${esc(p.name)} · ${esc(currentPathLabel(p.id))}</div></div>
    <div class="form-row"><label for="folder-name">新文件夹名称</label><input class="input" id="folder-name" name="name" maxlength="200" required autocomplete="off" placeholder="输入名称"></div></form>`;
  openModal({ title: "新建文件夹", body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" type="submit" form="folder-form">创建</button>`, type: "folder" });
}

function openRenameModal(item) {
  const body = `<form id="rename-form"><input type="hidden" name="key" value="${attr(encodeURIComponent(itemKey(item)))}">
    <div class="form-row"><label>${item.isDir ? "文件夹" : "文件"} · ${esc(providerName(item.provider))}</label><div class="hint">${esc(item.name)}</div></div>
    <div class="form-row"><label for="rename-name">新名称</label><input class="input" id="rename-name" name="newName" maxlength="200" required value="${attr(item.name)}"></div></form>`;
  openModal({ title: "重命名", body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" type="submit" form="rename-form">保存</button>`, type: "rename" });
}

async function deleteFileItem(item) {
  if (!confirm(`从“${providerName(item.provider)}”删除${item.isDir ? "文件夹" : "文件"}“${item.name}”？\n\n此操作会调用网盘删除接口，可能进入对应网盘的回收站。`)) return;
  try {
    await api("/api/files/delete", { method: "POST", body: { provider: item.provider, items: [{ fid: item.fid, name: item.name, isDir: item.isDir, category: item.category }] } });
    toast("已提交删除", "ok");
    await loadBrowse();
  } catch (error) { toast(error.message, "bad"); }
}

function openAccountModal(item) {
  const initial = (accountLabel(item) || "?").slice(0, 1).toUpperCase();
  const body = `<div class="account-badge"><span class="account-avatar" style="--c:${attr(item.color)}">${esc(initial)}</span><div><div class="account-title">${esc(accountLabel(item))}</div><div class="account-sub">${esc(item.name)} · ${item.isBusy ? (item.pauseOnBusy ? "当前忙时，下载将自动暂停" : "当前忙时（未启用自动暂停）") : "当前闲时"}</div></div></div>
      ${item.id === "quark" ? `<p class="settings-note" id="quarkWebAuthState">网页版授权：查询中…</p>` : ""}
      <p class="settings-note">解除绑定不影响网盘内的文件。</p>`;
  openModal({
    title: `${item.name} 账号`, subtitle: "来自各网盘服务适配器的登录状态", body,
    footer: `<button class="btn ghost" data-action="close-modal">关闭</button>${item.id === "quark" ? `<button class="btn hidden" id="btnQuarkWebAuth" data-action="quark-web-auth">网页版授权</button>` : ""}<button class="btn danger" data-action="revoke-provider" data-provider="${attr(item.id)}">解除绑定</button>`,
    type: "account"
  });
  if (item.id === "quark") {
    api("/api/providers/quark/web-auth/status").then((status) => {
      const stateLine = $("#quarkWebAuthState");
      const button = $("#btnQuarkWebAuth");
      if (!stateLine || !button) return;
      stateLine.textContent = status.bound ? "网页版授权：已授权" : "网页版授权：未授权（大文件下载需要）";
      button.classList.toggle("hidden", status.bound === true);
    }).catch((error) => {
      const stateLine = $("#quarkWebAuthState");
      if (stateLine) stateLine.textContent = `网页版授权：查询失败（${error.message}）`;
    });
  }
}

async function revokeProvider(id) {
  const isQuark = id === "quark";
  if (!confirm(isQuark ? "解除夸克账号在 PanHub 中的登录绑定？解除后还需用夸克 App 扫码完成官方授权撤销。" : `解除 ${providerName(id)} 在 PanHub 中的登录绑定？`)) return;
  try {
    const result = await api(`/api/providers/${id}/auth/revoke`, { method: "POST", body: {} });
    let webRevokeError = "";
    if (isQuark) {
      try { await api("/api/providers/quark/web-auth/revoke", { method: "POST", body: {} }); }
      catch (error) { webRevokeError = error.message; }
    }
    state.active.delete(id);
    await refreshProviders();
    await loadBrowse();
    if (isQuark) openQuarkRevokeResultModal(result, webRevokeError);
    else {
      closeModal();
      toast("已解除绑定", "ok");
    }
  } catch (error) { toast(error.message, "bad"); }
}

function openQuarkRevokeResultModal(result = {}, webRevokeError = "") {
  const qrImagePath = typeof result?.qrImagePath === "string" ? result.qrImagePath : "";
  const qrUrl = qrImagePath ? `${BASE}/api/providers/quark/auth/revoke-qr?p=${encodeURIComponent(qrImagePath)}` : "";
  const revokeUrl = /^https?:\/\//.test(result?.revokeUrl || "") ? result.revokeUrl : "";
  const msg = typeof result?.msg === "string" ? result.msg.trim() : "";
  openModal({
    title: "夸克账号已解除本地绑定",
    subtitle: "还需在夸克侧完成一次官方授权撤销，否则重新连接可能提示该账号已授权。",
    body: `<div class="login-box">
      ${qrUrl ? `<img class="login-qr" src="${attr(qrUrl)}" alt="夸克解除授权二维码">` : `<div class="login-state bad">未获取到官方解除授权二维码</div>`}
      <div class="login-state">请使用夸克 App 扫码完成解除授权</div>
      ${msg ? `<p class="login-help">${esc(msg)}</p>` : ""}
      <p class="login-help">无法扫码时，请打开夸克 App → 我的 → 登录授权 → 夸克 Skill 授权，手动解除本应用的授权。</p>
      ${revokeUrl ? `<a class="login-link" href="${attr(revokeUrl)}" target="_blank" rel="noopener noreferrer">打开夸克官方解除授权页面</a>` : ""}
      ${webRevokeError ? `<div class="notice">网页版登录态清理失败：${esc(webRevokeError)}</div>` : ""}
    </div>`,
    footer: `<button class="btn ghost" data-action="close-modal">关闭</button><button class="btn primary" data-action="quark-relogin">我已完成，重新连接</button>`,
    type: "quark-revoke"
  });
}

function qrSvg(text) {
  if (typeof window.qrcode !== "function") return "";
  try {
    const qr = window.qrcode(0, "M");
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 3, scalable: true });
  } catch { return ""; }
}

const LOGIN_TEXT = {
  alipan: "打开阿里云盘 App，使用右上角“扫一扫”扫描二维码。",
  cloud189: "打开天翼云盘 App，使用扫一扫功能扫描二维码。",
  pan115: "打开 115 生活 App，使用扫一扫功能扫描二维码。",
  pan123: "打开 123 云盘 App 扫一扫并确认登录（暂不支持微信扫码）。",
  ucpan: "打开 UC 浏览器或 UC 网盘 App，使用扫一扫功能扫描二维码。",
  quark: "在浏览器完成夸克网盘授权；如显示授权码，请粘贴到下方。"
};

function loginBody(providerId, data) {
  if (data.image) return `<img class="login-qr" src="${attr(data.image)}" alt="登录二维码">`;
  const text = data.qrcode || data.qrContent || data.content || data.authUrl || data.imageUrl || "";
  if (!text) return `<div class="login-state bad">网盘服务未返回可用的登录二维码：${esc(data.message || "未知响应")}</div>`;
  const svg = qrSvg(text);
  if (svg) return `<div class="login-qr">${svg}</div>`;
  return `<img class="login-qr" src="${attr(data.imageUrl || text)}" alt="登录二维码">`;
}

function loginLink(providerId, data) {
  const value = data.authUrl || data.qrcode || data.qrContent || data.content || "";
  if (!/^https?:\/\//.test(value)) return "";
  return `<a class="login-link" href="${attr(value)}" target="_blank" rel="noopener noreferrer">${providerId === "quark" ? "在新标签页打开授权页面" : "无法扫码时在新标签页打开二维码链接"}</a>`;
}

async function openLoginModal(providerId) {
  closeModal();
  const p = provider(providerId);
  const quarkWebOnly = providerId === "quark" && p?.bound;
  const seq = Date.now();
  state.modal = { type: "login", providerId, seq, timer: null, busy: false, quarkWebOnly };
  openModal({
    title: quarkWebOnly ? "夸克网盘 · 网页版授权" : `连接 ${p?.name || providerId}`,
    subtitle: quarkWebOnly ? "网页版授权用于官方 CLI 不支持的大文件下载。" : (providerId === "quark" ? "首次在浏览器完成授权码登录，随后扫码完成网页版授权。" : "扫码登录只在你与网盘官方之间完成，PanHub 只保存登录态用于文件访问。"),
    body: `<div class="login-box"><div class="login-state">${quarkWebOnly ? "正在检查网页版授权…" : "正在获取登录二维码…"}</div></div>`,
    footer: quarkWebOnly ? `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" data-action="login-restart" data-provider="quark">刷新二维码</button>` : `<button class="btn ghost" data-action="close-modal">取消</button>`,
    type: "login", wide: false
  });
  // openModal() initializes state.modal for a generic dialog; restore the
  // login state (same seq) so asynchronous QR responses are accepted.
  state.modal = { type: "login", providerId, seq, timer: null, busy: false, quarkWebOnly };
  if (quarkWebOnly) {
    await beginQuarkWebAuth(seq);
    if (state.modal?.seq === seq && !state.modal.quarkWebBound && !state.modal.quarkWebFailed) startLoginPolling(providerId, {}, seq);
    return;
  }
  try {
    const data = await api(`/api/providers/${providerId}/auth/start`, { method: "POST", body: {} });
    if (!state.modal || state.modal.seq !== seq) return;
    state.modal.data = data;
    renderLoginModal(providerId, data, seq);
    startLoginPolling(providerId, data, seq);
  } catch (error) {
    if (!state.modal || state.modal.seq !== seq) return;
    $(".login-box").innerHTML = `<div class="login-state bad">${esc(error.message)}</div><p class="login-help">可以关闭窗口后重试，或使用下方的备用导入方式（如该网盘支持）。</p>`;
  }
}

function loginFooter(providerId) {
  const caps = provider(providerId)?.capabilities || {};
  const canImport = ["alipan", "pan123"].includes(providerId) || ["pan115", "ucpan"].includes(providerId);
  return `<button class="btn ghost" data-action="close-modal">取消</button>${canImport ? `<button class="btn ghost" data-action="login-import" data-provider="${attr(providerId)}">凭证导入</button>` : ""}<button class="btn primary" data-action="login-restart" data-provider="${attr(providerId)}">${providerId === "quark" ? "重新获取授权" : "刷新二维码"}</button>`;
}

function renderLoginModal(providerId, data, seq) {
  let body;
  if (providerId === "quark") {
    const authUrl = /^https?:\/\//.test(data?.authUrl || "") ? data.authUrl : "";
    body = `<div class="login-box">
      <p class="login-help">先在浏览器打开夸克授权页面完成登录；如果页面显示授权码，请复制到下方提交。</p>
      ${authUrl ? `<a class="btn primary login-link" href="${attr(authUrl)}" target="_blank" rel="noopener noreferrer">打开夸克授权页面</a>` : `<div class="login-state bad">未获取到授权链接，请点击“刷新二维码”重试</div>`}
      <form id="login-code-form" style="margin-top:14px;text-align:left"><div class="form-row"><label for="login-code">授权码</label><input class="input" id="login-code" name="code" autocomplete="off" placeholder="粘贴授权页面显示的授权码"></div><button class="btn primary" type="submit">使用授权码登录</button></form>
      <div class="login-state" id="loginState">等待浏览器授权完成…</div>
    </div>`;
  } else {
    body = `<div class="login-box">
      ${loginBody(providerId, data)}
      <div class="login-state" id="loginState">请使用对应 App 扫码并确认</div>
      <p class="login-help">${esc(LOGIN_TEXT[providerId] || "请使用手机 App 扫码登录。")}</p>
      ${loginLink(providerId, data)}
    </div>`;
  }
  const modal = $(".modal");
  if (!modal) return;
  $(".modal-body").innerHTML = body;
  $(".modal-footer").innerHTML = loginFooter(providerId);
}

function loginSucceeded(providerId, seq) {
  if (!state.modal || state.modal.seq !== seq) return;
  if (providerId === "quark" && !state.modal.quarkWebBound) return;
  if (state.modal.timer) clearInterval(state.modal.timer);
  const label = $("#loginState");
  if (label) { label.textContent = "授权成功，账号已连接"; label.className = "login-state ok"; }
  setTimeout(async () => {
    try {
      closeModal();
      await refreshProviders({ browse: true });
      toast(`${providerName(providerId)} 已连接`, "ok");
    } catch (error) { toast(error.message, "bad"); }
  }, 520);
}

function loginExpired(message) {
  if (!state.modal) return;
  if (state.modal.timer) clearInterval(state.modal.timer);
  const label = $("#loginState");
  if (label) { label.textContent = message || "二维码已过期，请刷新后重试"; label.className = "login-state bad"; }
}

async function beginQuarkWebAuth(seq) {
  const modal = state.modal;
  if (!modal || modal.seq !== seq || modal.quarkWebBusy || modal.quarkWebFailed || modal.quarkWebToken) return;
  modal.quarkWebBusy = true;
  try {
    const status = await api("/api/providers/quark/web-auth/status");
    if (state.modal !== modal || modal.seq !== seq) return;
    if (status.bound) {
      modal.quarkWebBound = true;
      loginSucceeded("quark", seq);
      return;
    }
    const data = await api("/api/providers/quark/web-auth/start", { method: "POST", body: {} });
    if (state.modal !== modal || modal.seq !== seq) return;
    if (!data?.token || !data?.qrUrl) throw new Error("未获取到网页版授权二维码");
    modal.quarkWebToken = data.token;
    const title = $(".modal-title");
    if (title) title.textContent = "夸克网盘 · 网页版授权";
    const restart = $('[data-action="login-restart"]');
    if (restart) restart.textContent = "刷新二维码";
    const svg = qrSvg(data.qrUrl);
    $(".modal-body").innerHTML = `<div class="login-box">${svg ? `<div class="login-qr">${svg}</div>` : `<img class="login-qr" src="${attr(data.qrUrl)}" alt="夸克网页版授权二维码">`}<div class="login-state" id="loginState">请使用夸克 App 扫码完成网页版授权</div><p class="login-help">账号已连接；还需网页版授权，才能下载超过 50 MB 的文件。</p></div>`;
  } catch (error) {
    if (state.modal !== modal || modal.seq !== seq) return;
    modal.quarkWebFailed = true;
    const label = $("#loginState");
    if (label) { label.textContent = `网页版授权失败：${error.message}`; label.className = "login-state bad"; }
  } finally {
    modal.quarkWebBusy = false;
  }
}

async function pollQuarkWebAuth(seq) {
  const modal = state.modal;
  if (!modal || modal.seq !== seq || !modal.quarkWebToken || modal.quarkWebBusy) return;
  modal.quarkWebBusy = true;
  try {
    const data = await api(`/api/providers/quark/web-auth/poll?token=${encodeURIComponent(modal.quarkWebToken)}`);
    if (state.modal !== modal || modal.seq !== seq) return;
    const label = $("#loginState");
    if (data?.state === "ok") {
      modal.quarkWebToken = null;
      modal.quarkWebBound = true;
      loginSucceeded("quark", seq);
      return;
    }
    if (data?.state === "expired") {
      modal.quarkWebToken = null;
      modal.quarkWebFailed = true;
      if (label) { label.textContent = "网页版授权二维码已过期，请点击“刷新二维码”"; label.className = "login-state bad"; }
      return;
    }
    if (label) {
      label.className = "login-state";
      label.textContent = data?.state === "scanned"
        ? (data.message || "已扫码，请在夸克 App 中确认网页版授权")
        : "请使用夸克 App 扫码完成网页版授权";
    }
  } catch (error) {
    if (state.modal !== modal || modal.seq !== seq) return;
    const label = $("#loginState");
    if (label) { label.textContent = `网页版授权状态查询失败：${error.message}`; label.className = "login-state bad"; }
  } finally {
    modal.quarkWebBusy = false;
  }
}

function startLoginPolling(providerId, data, seq) {
  let failures = 0;
  state.modal.timer = setInterval(async () => {
    if (!state.modal || state.modal.seq !== seq) return;
    try {
      if (providerId === "quark") {
        if (state.modal.quarkWebToken) { await pollQuarkWebAuth(seq); return; }
        if (state.modal.quarkWebFailed) return;
        const snapshot = await api("/api/providers");
        const current = snapshot.providers.find((item) => item.id === providerId);
        state.providers = snapshot.providers;
        if (current?.bound) await beginQuarkWebAuth(seq);
        return;
      }
      const body = providerId === "cloud189" ? { handle: data.handle } : providerId === "ucpan" ? { loginId: data.loginId } : {};
      const pathname = providerId === "ucpan" ? "/api/account/login/poll" : providerId === "cloud189" ? "/api/account/qr/poll" : "/api/account/login/qr";
      const payload = await api(`/api/providers/${providerId}/auth/poll`, { method: "POST", body });
      failures = 0;
      const status = String(payload.state || payload.status || "").toLowerCase();
      if (status === "confirmed" || status === "ok") { loginSucceeded(providerId, seq); return; }
      const label = $("#loginState");
      if (label) {
        if (status === "scanned") label.textContent = "已扫码，请在手机 App 上确认登录";
        else label.textContent = providerId === "quark" ? "等待浏览器完成授权" : "请使用对应 App 扫码并确认";
      }
      if (["expired", "canceled", "cancelled", "refused"].includes(status)) loginExpired(status === "refused" ? "你在手机端取消了登录" : "二维码已过期，请刷新后重试");
    } catch (error) {
      if (!state.modal || state.modal.seq !== seq) return;
      failures += 1;
      if (["QR_EXPIRED", "LOGIN_EXPIRED", "TOKEN_INVALID"].includes(error.code) || /过期|失效/.test(error.message)) loginExpired(error.message);
      else if (failures >= 4) {
        const label = $("#loginState");
        if (label) { label.textContent = `状态查询暂时失败：${error.message}`; label.className = "login-state bad"; }
      }
    }
  }, 1800);
}

function openLoginImport(providerId) {
  const isToken = ["alipan", "pan123"].includes(providerId);
  const body = `<form id="login-import-form"><input type="hidden" name="provider" value="${attr(providerId)}">
    <div class="form-row"><label for="login-import-value">${isToken ? "refresh_token / Token" : "Cookie"}</label><textarea class="input" id="login-import-value" name="value" rows="4" autocomplete="off" spellcheck="false" placeholder="${isToken ? "粘贴从官方客户端获取的 refresh_token" : "粘贴完整 Cookie（仅支持该方式的网盘）"}"></textarea><div class="hint">凭证会发送给本机网盘适配器，不会显示在日志里。请只使用你自己的账号凭证，并注意其等同于登录凭据。</div></div></form>`;
  openModal({ title: `凭证导入 · ${providerName(providerId)}`, subtitle: "备用登录方式", body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" type="submit" form="login-import-form">验证并连接</button>`, type: "login-import" });
  state.modal.providerId = providerId;
}

/* -------------------------------------------------------------------------- */
/*                                  Schedules                                 */
/* -------------------------------------------------------------------------- */

function describeSchedule(plan) {
  if (plan.mode === "interval") return `每 ${plan.intervalMinutes} 分钟` + (plan.intervalMinutes >= 60 && plan.intervalMinutes % 60 === 0 ? `（${plan.intervalMinutes / 60} 小时）` : "");
  return `每天 ${plan.time}`;
}

function renderSchedules() {
  const host = $("#scheduleList");
  if (!state.schedules.length) {
    host.innerHTML = `<div class="empty-card">还没有自动更新计划</div>`;
    return;
  }
  host.innerHTML = `<div class="task-list">${state.schedules.map((plan) => {
    const p = provider(plan.provider);
    const result = plan.lastStatus === "success" ? `<span style="color:var(--success)">上次成功</span>` : plan.lastStatus === "failed" ? `<span style="color:var(--danger)">上次失败：${esc(plan.lastError || "")}</span>` : plan.lastStatus === "running" ? "正在执行" : "尚未运行";
    return `<article class="schedule-card">
      <div class="schedule-head"><div class="schedule-name"><span class="source-dot" style="--c:${attr(p?.color || "#64748b")}"></span>${esc(plan.name)}</div><label class="toggle-label"><input type="checkbox" data-action="schedule-toggle" data-id="${attr(plan.id)}" ${plan.enabled ? "checked" : ""}> 启用</label></div>
      <div class="schedule-grid">
        <div class="info-block"><div class="label">来源</div><div class="value" title="${attr(currentPathLabel(plan.provider))}">${esc(plan.provider ? providerName(plan.provider) : "")} · ${esc(plan.folderName)}</div></div>
        <div class="info-block"><div class="label">保存到 NAS</div><div class="value" title="${attr(plan.targetLabel)}">${esc(plan.targetLabel || "已授权的 NAS 目录")}</div></div>
        <div class="info-block"><div class="label">频率</div><div class="value">${esc(describeSchedule(plan))}</div></div>
        <div class="info-block"><div class="label">下次运行</div><div class="value">${plan.enabled ? formatTime(plan.nextRunAt) : "已暂停"}</div></div>
      </div>
      <div class="task-meta"><span>${result}</span>${plan.lastRunAt ? `<span>·</span><span>上次触发 ${formatTime(plan.lastRunAt)}</span>` : ""}</div>
      <div class="schedule-foot"><button type="button" class="btn small" data-action="schedule-run" data-id="${attr(plan.id)}">立即运行</button><button type="button" class="btn small ghost" data-action="schedule-edit" data-id="${attr(plan.id)}">编辑</button><button type="button" class="btn small ghost danger" data-action="schedule-delete" data-id="${attr(plan.id)}">删除</button></div>
    </article>`;
  }).join("")}</div>`;
}

async function openScheduleModal(editing = null) {
  const bound = boundProviders();
  if (!bound.length) { toast("请先连接网盘账号", "bad"); return; }
  const contextProviders = state.focusedProvider ? activeProviders().filter((item) => item.id === state.focusedProvider) : activeProviders();
  const candidates = editing ? bound : (contextProviders.length ? contextProviders : bound);
  let selected = editing?.provider || (state.focusedProvider && bound.some((item) => item.id === state.focusedProvider) ? state.focusedProvider : candidates[0]?.id || bound[0].id);
  if (!candidates.some((item) => item.id === selected) && !editing) selected = candidates[0].id;
  let dirMessage = "";
  try { await refreshAuthorizedDirs(true); } catch (error) { dirMessage = error.message; }
  const initialCrumbs = state.paths[selected] || [{ fid: provider(selected).rootFid, name: "根目录" }];
  const initialCurrent = initialCrumbs[initialCrumbs.length - 1];
  const folderFid = editing && editing.provider === selected ? editing.folderFid : initialCurrent.fid;
  const folderName = editing && editing.provider === selected ? editing.folderName : initialCurrent.name;
  const folderPath = editing && editing.provider === selected ? editing.folderPath : initialCrumbs.map((c) => c.name).join(" / ");
  // New plans always require an explicit target choice. Only editing keeps
  // the plan's own already-saved directory.
  const targetId = editing?.targetId || "";
  const options = candidates.map((item) => `<option value="${attr(item.id)}" ${item.id === selected ? "selected" : ""}>${esc(item.name)}</option>`).join("");
  const body = `<form id="schedule-form">
    <input type="hidden" id="schedule-edit-id" value="${attr(editing?.id || "")}">
    <input type="hidden" id="schedule-folder-fid" value="${attr(folderFid)}">
    <input type="hidden" id="schedule-folder-name" value="${attr(folderName)}">
    <input type="hidden" id="schedule-folder-path" value="${attr(folderPath)}">
    <input type="hidden" id="schedule-original-provider" value="${attr(editing?.provider || "")}">
    <div class="form-row"><label for="schedule-name-input">计划名称</label><input id="schedule-name-input" class="input" name="name" maxlength="80" value="${attr(editing?.name || `${folderName} 自动更新`)}"></div>
    <div class="form-grid-2"><div class="form-row"><label for="schedule-provider">来源网盘</label><select id="schedule-provider" class="input" name="provider">${options}</select></div>
    <div class="form-row"><label>来源目录（当前浏览位置）</label><div class="input" style="background:var(--surface-2);color:var(--muted)" id="schedule-source-label">${esc(providerName(selected))} · ${esc(folderPath)}</div></div></div>
    <div class="form-row"><label for="schedule-target">保存到 NAS 的位置</label>${dirMessage ? `<div class="notice">${esc(dirMessage)}</div>` : ""}${targetPickerMarkup({ selectId: "schedule-target", selectedId: targetId })}</div>
    <div class="form-grid-2"><div class="form-row"><label for="schedule-mode">频率</label><select id="schedule-mode" class="input" name="mode"><option value="daily" ${(!editing || editing.mode === "daily") ? "selected" : ""}>每天定时</option><option value="interval" ${editing?.mode === "interval" ? "selected" : ""}>按间隔定期</option></select></div>
    <div class="form-row" id="schedule-time-wrap"><label for="schedule-time">运行时间（本地时间）</label><input id="schedule-time" class="input" type="time" value="${attr(editing?.time || "02:00")}"></div>
    <div class="form-row hidden" id="schedule-interval-wrap"><label for="schedule-interval">间隔（分钟）</label><input id="schedule-interval" class="input" type="number" min="1" max="525600" value="${attr(editing?.intervalMinutes || 1440)}"></div></div>
    <div class="form-row"><label class="toggle-label"><input id="schedule-enabled" type="checkbox" ${editing?.enabled === false ? "" : "checked"}> 创建后启用</label></div>
  </form>`;
  openModal({ title: editing ? "编辑自动更新" : "新建自动更新", subtitle: "增量同步：未变化的文件跳过，新增或变化的文件更新到同一目录", body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" type="submit" form="schedule-form">保存计划</button>`, type: "schedule", wide: true });
  updateTargetSelect("schedule-target", targetId);
  const mode = $("#schedule-mode");
  const syncMode = () => { $("#schedule-time-wrap").classList.toggle("hidden", mode.value !== "daily"); $("#schedule-interval-wrap").classList.toggle("hidden", mode.value !== "interval"); };
  mode.addEventListener("change", syncMode); syncMode();
  if (editing) $("#schedule-provider").disabled = true;
  else $("#schedule-provider").addEventListener("change", (event) => {
    const id = event.target.value;
    const crumbs = state.paths[id] || [{ fid: provider(id).rootFid, name: "根目录" }];
    const current = crumbs[crumbs.length - 1];
    $("#schedule-folder-fid").value = current.fid;
    $("#schedule-folder-name").value = current.name;
    const pathLabel = crumbs.map((item) => item.name).join(" / ");
    $("#schedule-folder-path").value = pathLabel;
    $("#schedule-source-label").textContent = `${providerName(id)} · ${pathLabel}`;
    const defaultName = `${current.name} 自动更新`;
    if (!$("#schedule-edit-id").value) $("#schedule-name-input").value = defaultName;
  });
}

async function saveScheduleForm(form) {
  const id = $("#schedule-edit-id").value;
  const providerId = id ? $("#schedule-original-provider").value : $("#schedule-provider").value;
  const body = {
    name: $("#schedule-name-input").value.trim(), provider: providerId,
    folderFid: $("#schedule-folder-fid").value, folderName: $("#schedule-folder-name").value,
    folderPath: $("#schedule-folder-path").value, targetId: $("#schedule-target").value,
    mode: $("#schedule-mode").value, time: $("#schedule-time").value,
    intervalMinutes: Number($("#schedule-interval").value) || 1440, enabled: $("#schedule-enabled").checked
  };
  try {
    if (!body.targetId) throw new Error("请选择该计划保存到的已授权 NAS 目录");
    await api(id ? `/api/schedules/${encodeURIComponent(id)}` : "/api/schedules", { method: id ? "PUT" : "POST", body });
    toast(id ? "自动更新计划已更新" : "自动更新计划已创建", "ok");
    closeModal();
    await refreshSchedules();
  } catch (error) { toast(error.message, "bad"); }
}

async function refreshSchedules() {
  const data = await api("/api/schedules");
  state.schedules = data.schedules || [];
  if (state.view === "schedules") renderSchedules();
}

/* -------------------------------------------------------------------------- */
/*                                  Settings                                  */
/* -------------------------------------------------------------------------- */

function periodRowHtml(period) {
  const days = Array.isArray(period.days) && period.days.length ? period.days : [1, 2, 3, 4, 5];
  return `<div class="period-row">
    <input type="time" data-field="start" value="${attr(period.start)}" aria-label="忙时开始时间"> <span class="muted">至</span> <input type="time" data-field="end" value="${attr(period.end)}" aria-label="忙时结束时间">
    <span class="day-picks">${DAY_NAMES.map((name, index) => `<label><input type="checkbox" data-field="day" value="${index}" ${days.includes(index) ? "checked" : ""}><span>${name}</span></label>`).join("")}</span>
    <button type="button" class="row-btn danger" data-action="remove-period">移除</button>
  </div>`;
}

function renderSettings() {
  const host = $("#settingsContent");
  const settings = state.settings;
  if (!settings) { host.innerHTML = ""; return; }
  const busyCards = state.providers.map((item) => {
    const config = settings.busy[item.id] || { pauseOnBusy: true, periods: [] };
    const periods = config.periods.length ? config.periods.map(periodRowHtml).join("") : `<div class="no-period">暂无忙时时段</div>`;
    return `<div class="panel busy-provider-card" data-busy-provider="${attr(item.id)}">
      <div class="busy-top"><span class="source-dot" style="--c:${attr(item.color)}"></span><span class="provider-name">${esc(item.name)}</span>${item.isBusy ? `<span class="mini-label busy">当前忙时</span>` : `<span class="mini-label ok">当前闲时</span>`}</div>
      <label class="toggle-label" style="margin-bottom:10px"><input type="checkbox" data-field="pauseOnBusy" ${config.pauseOnBusy ? "checked" : ""}> 忙时自动暂停，闲时自动继续</label>
      <div class="period-list">${periods}</div>
      <button type="button" class="btn small ghost" data-action="add-period" data-provider="${attr(item.id)}">＋ 添加忙时时段</button>
    </div>`;
  }).join("");
  host.innerHTML = `<div class="settings-stack">
    <section class="settings-module">
      <div class="settings-module-head"><div><h2>下载设置</h2><p class="panel-desc">统一应用到所有网盘</p></div></div>
      <div class="settings-card-grid">
        <div class="panel download-settings-card">
          <label class="download-setting-label" for="setting-concurrency">并行下载任务数</label>
          <div class="concurrency-control"><input id="setting-concurrency" class="input" type="number" inputmode="numeric" min="1" max="6" step="1" value="${attr(settings.concurrency ?? 2)}"><span>个</span></div>
        </div>
      </div>
    </section>
    <section class="settings-module">
      <div class="settings-module-head"><div><h2>闲忙时设置</h2><p class="panel-desc">按网盘设置忙时自动暂停</p></div></div>
      <div class="settings-card-grid busy-grid">${busyCards}</div>
    </section>
  </div>`;
}

async function saveSettings() {
  const busy = {};
  try {
    for (const card of $$("[data-busy-provider]")) {
      const providerId = card.dataset.busyProvider;
      const periods = $$(".period-row", card).map((row) => {
        const start = $('[data-field="start"]', row).value;
        const end = $('[data-field="end"]', row).value;
        const days = $$('[data-field="day"]:checked', row).map((input) => Number(input.value));
        if (!start || !end) throw new Error(`${providerName(providerId)} 的忙时时段缺少开始或结束时间`);
        if (start === end) throw new Error(`${providerName(providerId)} 的忙时开始和结束时间不能相同`);
        if (!days.length) throw new Error(`${providerName(providerId)} 的忙时时段至少选择一天`);
        return { start, end, days };
      });
      busy[providerId] = { pauseOnBusy: $('[data-field="pauseOnBusy"]', card).checked, periods };
    }
    const concurrency = Number($("#setting-concurrency").value);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6) throw new Error("并行下载数量应为 1–6 的整数");
    const data = await api("/api/settings", {
      method: "PUT",
      body: { concurrency, busy }
    });
    state.settings = data.settings;
    state.authorizedDirs = data.directories || state.authorizedDirs;
    await refreshProviders();
    renderSettings();
    await refreshTasks();
    toast("设置已保存，并行数量与闲忙时规则已生效", "ok");
  } catch (error) { toast(error.message, "bad"); }
}

function addPeriod(providerId) {
  const card = $(`[data-busy-provider="${CSS.escape(providerId)}"]`);
  if (!card) return;
  $(".no-period", card)?.remove();
  const periodList = $(".period-list", card);
  const temp = document.createElement("div");
  temp.innerHTML = periodRowHtml({ start: "09:00", end: "18:00", days: [1, 2, 3, 4, 5] });
  periodList.appendChild(temp.firstElementChild);
}

/* -------------------------------------------------------------------------- */
/*                                Navigation/init                             */
/* -------------------------------------------------------------------------- */

async function switchView(view) {
  state.view = view;
  for (const name of ["files", "tasks", "schedules", "settings"]) $(`#view-${name}`).classList.toggle("hidden", name !== view);
  $$(".tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.tab === view));
  if (view === "tasks") refreshTasks().then(() => { renderTasks(); renderUploads(); });
  if (view === "schedules") refreshSchedules().then(renderSchedules).catch((error) => toast(error.message, "bad"));
  if (view === "settings") renderSettings();
  if (view === "files") renderFiles();
}

async function init() {
  bindEvents();
  try {
    const health = await api("/api/health");
    state.testMode = health.testMode === true;
    if (!state.testMode) await ensureTrimSdk();
    await refreshProviders({ initial: true, silent: true });
    const [settingsData, tasksData, schedulesData] = await Promise.all([api("/api/settings"), api("/api/tasks"), api("/api/schedules")]);
    state.settings = settingsData.settings;
    state.authorizedDirs = settingsData.directories || [];
    state.tasks = tasksData.tasks || [];
    state.schedules = schedulesData.schedules || [];
    state.uploadRefresh = await api("/api/uploads").catch(() => ({ items: [] }));
    state.uploads = state.uploadRefresh.items || [];
    $("#taskBadge").textContent = String(state.tasks.filter((task) => ["queued", "running", "scanning"].includes(task.state)).length);
    $("#taskBadge").classList.toggle("hidden", $("#taskBadge").textContent === "0");
    if (!activeProviders().length) {
      await loadBrowse();
    } else {
      await loadBrowse();
    }
    renderSettings();
    renderSchedules();
    refreshTasks();
  } catch (error) {
    setTopStatus("本地服务连接异常", true);
    toast(error.message, "bad");
  }
  setInterval(() => {
    if (document.hidden) return;
    refreshTasks().catch(() => {});
  }, 2200);
  setInterval(() => {
    if (document.hidden) return;
    refreshProviders({ silent: true }).catch(() => {});
  }, 15000);
}

function bindEvents() {
  document.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    try {
      if (action === "close-modal") return closeModal();
      if (action === "backdrop-close" && event.target === target) return closeModal();
      if (action === "open-provider") {
        const item = provider(target.dataset.provider);
        if (!item) return;
        if (!item.online) { await refreshProviders({ browse: true }); return; }
        if (item.bound) openAccountModal(item); else openLoginModal(item.id);
        return;
      }
      if (action === "revoke-provider") return revokeProvider(target.dataset.provider);
      if (action === "login-restart") return openLoginModal(target.dataset.provider);
      if (action === "login-import") return openLoginImport(target.dataset.provider);
      if (action === "quark-web-auth") { closeModal(); await openLoginModal("quark"); return; }
      if (action === "quark-relogin") { closeModal(); await openLoginModal("quark"); return; }
      if (action === "enter-folder") { const item = findVisibleByKey(target.dataset.key); if (item) await enterFolder(item); return; }
      if (action === "browser-one") { const item = findVisibleByKey(target.dataset.key); if (item) browserDownloadOne(item); return; }
      if (action === "jump-path") { await jumpPath(target.dataset.provider, Number(target.dataset.index)); return; }
      if (action === "mixed-root") { await goMixedRoot(); return; }
      if (action === "pick-nas-dir") {
        const selectId = target.dataset.select;
        if (!selectId) return;
        const original = target.textContent;
        target.disabled = true; target.textContent = "正在打开目录选择器…";
        try {
          const id = await pickNasDirectory();
          if (id) {
            updateTargetSelect(selectId, id);
          toast("系统目录已选择并授权", "ok");
          } else toast("目录已返回，但尚未出现在授权列表；请点击“刷新授权目录”同步", "bad");
        } finally { target.disabled = false; target.textContent = original; }
        return;
      }
      if (action === "refresh-nas-dirs") { await refreshDirectoryAndResetSelect(target.dataset.select, target); return; }
      if (action === "rename-item") { const item = findVisibleByKey(target.dataset.key); if (item) openRenameModal(item); return; }
      if (action === "delete-item") { const item = findVisibleByKey(target.dataset.key); if (item) await deleteFileItem(item); return; }
      if (action === "task-action") { await taskAction(target.dataset.id, target.dataset.op); return; }
      if (action === "upload-action") {
        const op = target.dataset.op;
        if (op === "delete" && !confirm("删除这条上传任务记录？")) return;
        await api(`/api/uploads/${encodeURIComponent(target.dataset.provider)}/${encodeURIComponent(target.dataset.id)}/${op}`, { method: "POST", body: {} });
        await refreshTasks(); renderUploads(); return;
      }
      if (action === "schedule-toggle") return;
      if (action === "schedule-run") {
        try { await api(`/api/schedules/${encodeURIComponent(target.dataset.id)}/run`, { method: "POST", body: {} }); toast("自动更新任务已加入下载队列", "ok"); await refreshSchedules(); await refreshTasks(); switchView("tasks"); } catch (error) { toast(error.message, "bad"); }
        return;
      }
      if (action === "schedule-edit") { const plan = state.schedules.find((item) => item.id === target.dataset.id); if (plan) openScheduleModal(plan); return; }
      if (action === "schedule-delete") {
        if (!confirm("删除这个自动更新计划？已下载的文件和已有下载任务记录会保留。")) return;
        await api(`/api/schedules/${encodeURIComponent(target.dataset.id)}`, { method: "DELETE" });
        await refreshSchedules(); toast("计划已删除", "ok"); return;
      }
      if (action === "add-period") { addPeriod(target.dataset.provider); return; }
      if (action === "remove-period") { target.closest(".period-row")?.remove(); return; }
    } catch (error) { toast(error.message, "bad"); }
  });

  document.addEventListener("change", async (event) => {
    const target = event.target;
    const action = target.dataset?.action;
    try {
      if (target.matches?.("[data-target-select]")) {
        updateTargetSelect(target.id, target.value);
      } else if (action === "toggle-provider") {
        const id = target.dataset.provider;
        if (target.checked) { if (provider(id)?.bound) state.active.add(id); } else state.active.delete(id);
        renderSourceFilters();
        if (!target.checked && state.focusedProvider === id) {
          renderProviders();
          await goMixedRoot();
        } else if (state.search.active) {
          renderProviders();
          await loadSearch(state.search.keyword);
        } else {
          renderProviders(); renderPathRack();
          if (state.focusedProvider) { renderFiles(); updateToolbar(); }
          else await loadBrowse();
        }
      } else if (action === "toggle-item") {
        const key = decodeURIComponent(target.dataset.key);
        const item = findVisibleByKey(target.dataset.key);
        if (!item) return;
        if (target.checked) state.selected.set(key, item); else state.selected.delete(key);
        renderFiles();
      } else if (action === "schedule-toggle") {
        await api(`/api/schedules/${encodeURIComponent(target.dataset.id)}/toggle`, { method: "POST", body: { enabled: target.checked } });
        await refreshSchedules();
        toast(target.checked ? "计划已启用" : "计划已暂停", "ok");
      }
    } catch (error) { toast(error.message, "bad"); }
  });

  $("#selectAll").addEventListener("change", (event) => {
    const items = visibleItems();
    if (event.target.checked) items.forEach((item) => state.selected.set(itemKey(item), item));
    else state.selected.clear();
    renderFiles();
  });

  document.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    try {
      if (form.id === "search-form") {
        const keyword = $("#searchInput").value.trim();
        if (!keyword) { clearSearch(); return; }
        await loadSearch(keyword);
      } else if (form.id === "download-form") {
        await downloadToNas([...state.selected.values()], $("#download-target").value);
      } else if (form.id === "upload-form") await submitUploadForm(form);
      else if (form.id === "folder-form") {
        await api("/api/files/folder", { method: "POST", body: { provider: form.provider.value, parentFid: form.parentFid.value, name: form.name.value.trim() } });
        closeModal(); toast("文件夹已创建", "ok"); await loadBrowse();
      } else if (form.id === "rename-form") {
        const item = findVisibleByKey(form.key.value);
        if (!item) throw new Error("文件已不在当前列表");
        await api("/api/files/rename", { method: "POST", body: { provider: item.provider, fid: item.fid, item, oldName: item.name, newName: form.newName.value.trim(), isDir: item.isDir, name: form.newName.value.trim() } });
        closeModal(); toast("重命名成功", "ok"); await loadBrowse();
      } else if (form.id === "schedule-form") await saveScheduleForm(form);
      else if (form.id === "login-import-form") {
        const providerId = form.provider.value;
        const value = form.value.value.trim();
        if (!value) throw new Error("请输入凭证");
        const isToken = ["alipan", "pan123"].includes(providerId);
        await api(`/api/providers/${providerId}/auth/token`, { method: "POST", body: isToken ? { token: value } : { cookie: value } });
        closeModal(); await refreshProviders(); await loadBrowse(); toast(`${providerName(providerId)} 已连接`, "ok");
      } else if (form.id === "login-code-form") {
        const providerId = state.modal?.providerId;
        if (providerId !== "quark") return;
        const code = form.code.value.trim();
        if (!code) throw new Error("请输入授权码");
        const seq = state.modal.seq;
        await api(`/api/providers/${providerId}/auth/token`, { method: "POST", body: { code } });
        if (!state.modal || state.modal.seq !== seq) return;
        const label = $("#loginState");
        if (label) { label.textContent = "授权码已验证，正在进入网页版授权…"; label.className = "login-state ok"; }
        await beginQuarkWebAuth(seq);
      }
    } catch (error) { toast(error.message, "bad"); }
  });

  $$(".tab").forEach((tab) => tab.addEventListener("click", () => switchView(tab.dataset.tab)));
  $("#btnRefreshFiles").addEventListener("click", async () => {
    await refreshProviders({ silent: true });
    if (state.search.active) await loadSearch(state.search.keyword); else await loadBrowse();
  });
  $("#btnClearSearch")?.addEventListener("click", clearSearch);
  $("#searchInput")?.addEventListener("input", (event) => { $("#btnClearSearch")?.classList.toggle("hidden", !event.target.value); });
  $("#btnDownloadNas").addEventListener("click", openDownloadNasModal);
  $("#btnDownloadBrowser").addEventListener("click", browserDownloadSelected);
  $("#btnNewFolder").addEventListener("click", openNewFolderModal);
  $("#btnUpload").addEventListener("click", () => openUploadModal());
  $("#btnScheduleCurrent").addEventListener("click", () => openScheduleModal());
  $("#btnRefreshTasks").addEventListener("click", refreshTasks);
  $("#btnNewSchedule").addEventListener("click", () => openScheduleModal());
  $("#btnSaveSettings").addEventListener("click", saveSettings);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && state.modal) closeModal(); });
}

init();
