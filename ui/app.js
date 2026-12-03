"use strict";

const { invoke, Channel } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);

const pages = {
  catalog: ["发现", "FLiNG 最近更新的修改器"],
  library: ["修改器库", "已下载的修改器与匹配到的本机游戏"],
  downloads: ["下载", "下载队列与已保存的文件"],
  security: ["安全与防误报", "Defender 排除项、文件完整性与误删检测"],
  settings: ["设置", "下载、网络、启动行为与界面偏好"]
};
const tabOrder = ["catalog", "library", "downloads", "security", "settings"];
const storageKey = "trainerdock.library.v1";
const metadata = new Map();
const favorites = new Set();
const coverCache = new Map();
const matches = new Map();
const updates = new Map();
const latestVersions = new Map();
try {
  for (const [id, version] of JSON.parse(localStorage.getItem("trainerdock.latestVersions") || "[]")) {
    if (Number.isSafeInteger(id) && typeof version?.key === "string") latestVersions.set(id, version);
  }
} catch {}
const transfers = new Map();
const verified = new Map();
const notices = [];
let filesByGame = {};
let missing = [];
let running = new Set();
let defender = null;
let catalog = { trainers: [], page: 1, hasNext: false, loading: false };
let localGames = [];
let localError = "";
let view = "catalog";
let catalogFilter = "all";
let libraryFilter = "all";
let viewMode = "cards";
let prefs = null;
let selection = null;
let drawerTrigger = null;
let searchSequence = 0;
let searchTimer;
let scanning;
let checking;
let scanAttempted = false;
let lastSync = "";

try {
  for (const entry of JSON.parse(localStorage.getItem(storageKey) || "[]")) {
    if (!Number.isSafeInteger(entry.trainer?.id)) continue;
    metadata.set(entry.trainer.id, entry.trainer);
    if (entry.favorite) favorites.add(entry.trainer.id);
  }
  viewMode = localStorage.getItem("trainerdock.viewMode") === "list" ? "list" : "cards";
} catch {
  // A damaged cache can be rebuilt from downloaded files and the catalog.
}

/* ------------------------------------------------------------------ helpers */

function h(tag, props, ...kids) {
  const node = document.createElement(tag);
  if (typeof props === "string") props = { class: props };
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "style") node.style.cssText = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...kids.flat().filter((kid) => kid != null && kid !== false));
  return node;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const icons = {
  play: '<polygon points="6 4 20 12 6 20 6 4"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  up: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  shieldCheck: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/>',
  alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  hash: '<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>',
  more: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  box: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  game: '<rect x="2" y="6" width="20" height="12" rx="4"/><line x1="6" y1="12" x2="10" y2="12"/><line x1="8" y1="10" x2="8" y2="14"/><circle cx="15.5" cy="11" r=".8"/><circle cx="17.5" cy="13" r=".8"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>'
};

function icon(name, size = 14) {
  const node = el("span", "ico");
  node.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[name] || ""}</svg>`;
  node.style.display = "inline-flex";
  return node;
}

function button(label, action, variant = "secondary", ico = null) {
  const node = el("button", "btn btn-" + variant + " btn-sm");
  node.type = "button";
  if (ico) node.append(icon(ico));
  if (label) node.append(label instanceof Node ? label : document.createTextNode(label));
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    Promise.resolve().then(() => action(event)).catch((error) => notify(String(error), "error"));
  });
  return node;
}

function iconButton(name, title, action, variant = "ghost") {
  const node = button(null, action, variant, name);
  node.classList.add("btn-icon");
  node.title = title;
  node.setAttribute("aria-label", title);
  return node;
}

function notify(message, type = "info") {
  const box = $("toast-container");
  const mark = { success: "✓", error: "✕", warn: "!", info: "i" }[type] || "i";
  const toast = h("div", "toast " + type, h("span", "toast-icon", mark), h("span", "toast-msg", message));
  const close = h("button", { class: "toast-close", "aria-label": "关闭", onclick: () => toast.remove() }, "✕");
  toast.append(close);
  box.append(toast);
  while (box.children.length > 4) box.firstElementChild.remove();
  setTimeout(() => toast.remove(), type === "error" ? 7000 : 4000);
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(0) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

function fmtTime(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false }) : "—";
}

function ago(ms) {
  const diff = Math.max(0, Date.now() - ms) / 1000;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return Math.floor(diff / 60) + " 分钟前";
  if (diff < 86400) return Math.floor(diff / 3600) + " 小时前";
  return Math.floor(diff / 86400) + " 天前";
}

function saveMetadata() {
  const ids = new Set([...favorites, ...Object.keys(filesByGame).map(Number)]);
  const records = [...ids].filter((id) => metadata.has(id)).map((id) => ({
    trainer: metadata.get(id),
    favorite: favorites.has(id)
  }));
  try {
    localStorage.setItem(storageKey, JSON.stringify(records));
  } catch {
    // Local files remain available even when preference storage is unavailable.
  }
}

function labelFor(trainer) {
  const alias = aliases.find(([name]) => normalized(name) === normalized(trainer.title));
  return alias?.[1] || trainer.title;
}

function normalized(title) {
  return title.normalize("NFKC").toLowerCase().replace(/[™®]/g, "").replace(/[^\p{Letter}\p{Number}]/gu, "");
}

function searchTerms(query) {
  if (!query) return "";
  const key = normalized(query);
  const alias = key && aliases.find(([, name, terms]) =>
    normalized(name).includes(key) || terms.toLowerCase().split(/\s+/).includes(query.toLowerCase())
  );
  return alias?.[0] || query;
}

function toggleFavorite(id) {
  if (favorites.has(id)) favorites.delete(id);
  else favorites.add(id);
  saveMetadata();
  render();
  if (selection) renderDetails();
}

/* ----------------------------------------------------------- notifications */

function addNotice(id, kind, title, desc, action) {
  if (notices.some((notice) => notice.id === id)) return;
  notices.unshift({ id, kind, title, desc, action, time: Date.now(), read: false });
  notices.length = Math.min(notices.length, 40);
  updateChrome();
}

function dropNotice(prefix) {
  for (let index = notices.length - 1; index >= 0; index--) {
    if (notices[index].id.startsWith(prefix)) notices.splice(index, 1);
  }
}

function openNotifications() {
  const pop = $("notif-popover");
  if (pop.classList.contains("open")) return closeNotifications();
  closeMenu();
  const list = h("div", "notif-list");
  if (!notices.length) list.append(h("div", { class: "muted", style: "padding:30px;text-align:center" }, "暂无通知"));
  const colors = { update: "amber", warn: "red", done: "green", info: "accent" };
  const marks = { update: "↑", warn: "!", done: "✓", info: "i" };
  for (const notice of notices) {
    const color = colors[notice.kind] || "accent";
    const item = h("div", { class: "notif-item" + (notice.read ? "" : " unread"), role: "button", tabindex: "0" },
      h("div", { class: "notif-icon", style: `background:var(--${color}-soft);color:var(--${color})` }, marks[notice.kind] || "i"),
      h("div", { style: "min-width:0;flex:1" },
        h("div", "notif-title", notice.title),
        h("div", "notif-desc", notice.desc),
        h("div", "notif-time", ago(notice.time))));
    item.addEventListener("click", () => {
      notice.read = true;
      closeNotifications();
      notice.action?.();
      updateChrome();
    });
    list.append(item);
  }
  pop.replaceChildren(
    h("div", "popover-header",
      h("strong", null, "通知中心"),
      button("全部已读", () => {
        notices.forEach((notice) => { notice.read = true; });
        updateChrome();
        closeNotifications();
        openNotifications();
      }, "ghost")),
    list,
    h("div", "popover-footer", h("span", "muted", "最近 " + notices.length + " 条"), button("清空", () => {
      notices.length = 0;
      updateChrome();
      closeNotifications();
    }, "ghost")));
  const rect = $("btn-notif").getBoundingClientRect();
  pop.style.top = rect.bottom + 6 + "px";
  pop.style.left = Math.max(8, Math.min(window.innerWidth - 368, rect.right - 360)) + "px";
  pop.classList.add("open");
}

function closeNotifications() {
  $("notif-popover").classList.remove("open");
}

/* ----------------------------------------------------------- menu & modal */

function openMenu(event, items, anchor = null) {
  event.preventDefault();
  event.stopPropagation();
  closeNotifications();
  closeMenu();
  const menu = $("ctx-menu");
  menu.replaceChildren();
  for (const item of items) {
    if (item === "-") {
      menu.append(document.createElement("hr"));
      continue;
    }
    const node = h("button", { class: item.danger ? "danger" : "", role: "menuitem", type: "button" }, h("span", null, item.label));
    node.addEventListener("click", () => {
      closeMenu();
      anchor?.focus();
      Promise.resolve().then(item.action).catch((error) => notify(String(error), "error"));
    });
    menu.append(node);
  }
  menu.classList.add("open");
  const rect = (anchor || event.target).getBoundingClientRect();
  const x = anchor ? rect.right - menu.offsetWidth : event.clientX || rect.left;
  const y = anchor ? rect.bottom + 6 : event.clientY || rect.bottom;
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + "px";
  menu.style.top = Math.min(y, window.innerHeight - menu.offsetHeight - 8) + "px";
  if (anchor) {
    anchor.setAttribute("aria-expanded", "true");
    menu.querySelector("button")?.focus();
  }
}

function closeMenu() {
  $("ctx-menu").classList.remove("open");
  $("refresh-menu").setAttribute("aria-expanded", "false");
}

function openModal({ title, sub, body, footer, size, brand = false, dismissible = true }) {
  const modal = $("modal");
  modal.className = "modal" + (size ? " " + size : "");
  modal.setAttribute("aria-labelledby", "modal-title");
  modal.replaceChildren(
    h("div", "modal-header",
      h("div", "modal-heading",
        brand ? h("img", { class: "modal-logo", src: "logo.png", alt: "" }) : null,
        h("div", null, h("h3", { id: "modal-title" }, title), sub ? h("p", null, sub) : null)),
      h("button", { class: "modal-close", "aria-label": "关闭", hidden: !dismissible, onclick: closeModal }, "✕")),
    h("div", "modal-body", body));
  if (footer) modal.append(h("div", "modal-footer", footer));
  $("modal-backdrop").classList.add("open");
  modal.focus();
}

let cancelConfirmation;
function closeModal() {
  $("modal-backdrop").classList.remove("open");
  const cancel = cancelConfirmation;
  cancelConfirmation = undefined;
  cancel?.(false);
}

function confirmDialog(title, message, okLabel = "确定", danger = false, cancelLabel = "取消") {
  return new Promise((resolve) => {
    const done = (value) => {
      cancelConfirmation = undefined;
      closeModal();
      resolve(value);
    };
    cancelConfirmation = resolve;
    openModal({
      title,
      body: typeof message === "string"
        ? h("p", { style: "margin:4px 0 0;color:var(--text-secondary)" }, message)
        : message,
      footer: [button(cancelLabel, () => done(false), "ghost"), button(okLabel, () => done(true), danger ? "danger" : "primary")]
    });
  });
}

function openHelp() {
  const rows = [
    ["聚焦搜索", "Ctrl K"], ["折叠侧边栏", "Ctrl B"], ["切换明暗主题", "Ctrl Shift L"],
    ["切换到第 1-5 页", "Ctrl 1~5"], ["刷新目录", "F5"], ["快捷键帮助", "F1"], ["关闭抽屉/弹窗", "Esc"], ["卡片更多操作", "右键"]
  ];
  openModal({
    title: "快捷键与帮助",
    sub: "Trainer 适配器是 FLiNG 修改器的第三方客户端，仅限单机/离线游戏使用。",
    body: h("div", "kbd-list", rows.map(([name, keys]) =>
      h("div", "shortcut-row", h("span", null, name), h("span", null, keys.split(" ").map((key) => h("span", { class: "kbd", style: "margin-left:4px" }, key)))))),
    footer: [button("访问 FLiNG 官网", () => invoke("open_home"), "ghost", "folder"), button("知道了", closeModal, "primary")]
  });
}

/* ------------------------------------------------------------------ chrome */

function updateChrome() {
  const active = [...transfers.values()].filter((task) => task.status === "active").length;
  const queued = [...transfers.values()].filter((task) => task.status === "queued").length;
  const issues = missing.length + (defender && defender.excluded === false ? 1 : 0);
  $("badge-catalog").textContent = catalog.trainers.length || "";
  $("badge-matched").textContent = new Set([...matches.keys(), ...Object.keys(filesByGame).map(Number)]).size || "";
  $("badge-downloads").textContent = active + queued || "";
  $("badge-security").textContent = issues || "";
  const unread = notices.filter((notice) => !notice.read).length;
  $("notif-count").hidden = !unread;
  $("notif-count").textContent = unread;
  const version = $("app-version");
  version.hidden = !prefs?.version;
  if (prefs?.version) version.textContent = "v" + prefs.version;
}

function switchView(next) {
  if (!pages[next]) return;
  view = next;
  closeDetails(false);
  closeMenu();
  closeNotifications();
  $("main-content").scrollTop = 0;
  render();
  if (next === "library" && !scanAttempted) void scanGames();
  if (next === "security") void refreshSecurity();
}

function render() {
  for (const tab of document.querySelectorAll(".nav-item")) {
    const active = tab.dataset.tab === view;
    tab.classList.toggle("active", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  updateChrome();
  $("main-content").replaceChildren({
    catalog: renderCatalog,
    library: renderLibrary,
    downloads: renderDownloads,
    security: renderSecurity,
    settings: renderSettings
  }[view]());
}

function heading(title, description, ...actions) {
  const banner = el("header", "hero-banner");
  const info = el("div");
  info.append(el("h1", "hero-title", title));
  if (description) info.append(el("p", "hero-sub", description));
  const controls = el("div", "row-actions");
  controls.append(...actions);
  banner.append(info, controls);
  return banner;
}

function empty(message, ...actions) {
  const box = el("div", "empty-state");
  box.append(h("div", "empty-icon", icon("box", 22)), h("h4", null, message));
  if (actions.length) box.append(h("div", { style: "margin-top:12px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap" }, actions));
  return box;
}

function statCard(ico, color, label, value) {
  return h("div", "stat-card",
    h("div", { class: "stat-icon", style: `background:var(--${color}-soft);color:var(--${color})` }, icon(ico, 18)),
    h("div", { style: "min-width:0" },
      h("div", "stat-label", label),
      h("div", { class: "stat-value", style: `color:var(--${color})` }, value)));
}

function filters(options, selected, set) {
  const group = el("div", "pill-group");
  for (const [key, label, count] of options) {
    const control = el("button", "filter-pill" + (key === selected ? " active" : ""));
    control.type = "button";
    control.append(label);
    if (count != null) control.append(h("span", "count", String(count)));
    control.setAttribute("aria-pressed", String(key === selected));
    control.addEventListener("click", () => set(key));
    group.append(control);
  }
  return h("div", "toolbar", group);
}

/* ------------------------------------------------------------------- covers */

function cover(trainer, ratioClass = "") {
  const wrap = h("div", "cover-wrap " + ratioClass);
  const art = h("div", "cover-fallback", labelFor(trainer).slice(0, 2));
  wrap.append(art);
  if (trainer.cover) {
    const src = trainer.cover;
    if (!coverCache.has(src)) coverCache.set(src, invoke("cover_image", { url: src }).catch(() => null));
    void coverCache.get(src).then((data) => {
      if (!data || !wrap.isConnected) return;
      const image = el("img", "trainer-cover");
      image.alt = "";
      image.src = data;
      art.replaceWith(image);
    });
  }
  return wrap;
}

/* -------------------------------------------------------------- trainer state */

function localFiles(id) {
  return filesByGame[id] || [];
}

function isRunning(file) {
  return running.has(file.name.toLowerCase());
}

function markLatest(id, version) {
  if (version) latestVersions.set(id, version);
  else latestVersions.delete(id);
  syncUpdate(id);
  try { localStorage.setItem("trainerdock.latestVersions", JSON.stringify([...latestVersions])); } catch {}
}

function syncUpdate(id) {
  const latest = latestVersions.get(id);
  const files = localFiles(id);
  if (latest && files.length && !files.some((file) => file.key === latest.key)) updates.set(id, latest);
  else updates.delete(id);
}

function preferredFile(id) {
  const files = localFiles(id);
  return files.find(isRunning) || files.find((file) => file.key === latestVersions.get(id)?.key) || files[0];
}

function oldVersion(id, file) {
  const latest = latestVersions.get(id);
  return Boolean(latest && latest.key !== file.key);
}

function trainerRunning(id) {
  return localFiles(id).some(isRunning);
}

function statusOf(id) {
  if (trainerRunning(id)) return ["运行中", "tag-green"];
  const files = localFiles(id);
  const task = transfers.get(id);
  const latest = updates.get(id);
  if (task?.status === "active" || task?.status === "queued") {
    if (latest && (!task.key || task.key === latest.key)) {
      return [task.status === "active" ? "更新中" : "更新排队中", "tag-blue"];
    }
    if (!files.length) return [task.status === "active" ? "下载中" : "下载排队中", "tag-blue"];
  }
  if (latest) return ["待更新", "tag-amber"];
  if (files.some((file) => file.key === latestVersions.get(id)?.key)) return ["已是最新", "tag-green"];
  if (files.length) return ["已下载", "tag-green"];
  if (missing.some((entry) => entry.id === id)) return ["疑似被隔离", "tag-red"];
  return ["待下载", "tag-neutral"];
}

function openTrainerMenu(event, trainer) {
  const files = localFiles(trainer.id);
  const items = [
    { label: "查看详情", action: () => openDetails(trainer) },
    { label: favorites.has(trainer.id) ? "取消收藏" : "加入收藏", action: () => toggleFavorite(trainer.id) },
    "-"
  ];
  if (files.length) {
    const file = preferredFile(trainer.id);
    const latest = updates.get(trainer.id);
    if (isRunning(file)) items.push({ label: "停止修改器", action: () => stopFile(trainer, file) });
    else if (latest) items.push({ label: "更新", action: () => enqueueDownload(trainer, latest.key) });
    else if (/\.exe$/i.test(file.name) && !oldVersion(trainer.id, file)) {
      items.push({ label: "启动修改器", action: () => launchFile(trainer, file) });
    }
    items.push({ label: "打开文件位置", action: () => invoke("show_local_file", fileArgs(trainer.id, file)) });
  } else {
    items.push({ label: "下载修改器", action: () => enqueueDownload(trainer) });
  }
  items.push({ label: "打开官网原帖", action: () => invoke("open_source", { id: trainer.id }) });
  if (files.length) {
    items.push("-", { label: "删除本地文件", danger: true, action: () => removeFile(trainer, preferredFile(trainer.id)) });
  }
  openMenu(event, items);
}

function quickAction(trainer) {
  const files = localFiles(trainer.id);
  const file = preferredFile(trainer.id);
  if (file && isRunning(file)) return launchButton(trainer, file);
  const task = transfers.get(trainer.id);
  if (task && (task.status === "active" || task.status === "queued")) {
    const done = task.total ? Math.min(100, Math.round((task.bytes / task.total) * 100)) + "%" : task.status === "queued" ? "排队" : "…";
    const node = button(done, () => switchView("downloads"), "secondary");
    return node;
  }
  if (!files.length) return button("下载", () => enqueueDownload(trainer), "primary", "download");
  return launchButton(trainer, file);
}

/* ----------------------------------------------------------------- catalog */

async function loadCatalog(page = 1) {
  const sequence = ++searchSequence;
  catalog = { trainers: [], page, hasNext: false, loading: true };
  $("titlebar-sync-time").textContent = "正在读取";
  $("status-dot").classList.remove("offline");
  render();
  try {
    const query = searchTerms($("global-search").value.trim());
    const result = await invoke("search", { query, page });
    if (sequence !== searchSequence) return;
    catalog = { ...result, page, loading: false };
    for (const trainer of result.trainers) metadata.set(trainer.id, trainer);
    lastSync = new Date().toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
    $("titlebar-sync-time").textContent = "已同步 " + lastSync;
  } catch (error) {
    if (sequence !== searchSequence) return;
    catalog = { ...catalog, loading: false, error: String(error) };
    $("titlebar-sync-time").textContent = "连接失败";
    $("status-dot").classList.add("offline");
  }
  if (view === "catalog") render();
}

function refreshCatalog() {
  clearTimeout(searchTimer);
  if (view !== "catalog" || selection) switchView("catalog");
  $("main-content").scrollTop = 0;
  return loadCatalog();
}

function trainerCard(trainer) {
  const [statusLabel, statusClass] = statusOf(trainer.id);
  const running = trainerRunning(trainer.id);
  const fav = favorites.has(trainer.id);
  const star = h("button", { class: "star-btn" + (fav ? " starred" : ""), "aria-label": fav ? "取消收藏" : "收藏", title: fav ? "取消收藏" : "收藏" }, fav ? "★" : "☆");
  star.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleFavorite(trainer.id);
  });
  const tags = h("div", "badges-row");
  if (statusLabel !== "待下载") tags.append(h("span", "tag " + statusClass, statusLabel));
  const art = cover(trainer);
  art.append(h("div", "cover-overlay", tags, star));
  const name = h("button", { class: "game-name", type: "button" }, labelFor(trainer));
  name.addEventListener("click", (event) => {
    event.stopPropagation();
    openDetails(trainer, name);
  });
  const titles = h("div", "card-titles", name);
  if (labelFor(trainer) !== trainer.title) titles.append(h("p", "card-title-en", trainer.title));
  const meta = h("div", "meta-row",
    trainer.gameVersion ? h("span", null, trainer.gameVersion) : null,
    trainer.gameVersion && trainer.updated ? h("span", "dot") : null,
    trainer.updated ? h("span", null, trainer.updated) : null,
    trainer.options ? [h("span", "dot"), h("span", null, trainer.options + " 项功能")] : null);
  const platforms = (trainer.platforms || []).slice(0, 3).map((name) => h("span", "tag tag-neutral", name));
  const card = h("article", { class: "trainer-card" + (running ? " is-running" : "") },
    art,
    h("div", "card-body", titles, meta, platforms.length ? h("div", "badges-row", platforms) : null,
      h("div", "card-actions", h("span", "muted-mini"), h("div", { style: "display:flex;gap:6px" },
        button("详情", () => openDetails(trainer), "ghost"), quickAction(trainer)))));
  card.addEventListener("click", () => openDetails(trainer));
  card.addEventListener("contextmenu", (event) => openTrainerMenu(event, trainer));
  return card;
}

function trainerRow(trainer) {
  const [statusLabel, statusClass] = statusOf(trainer.id);
  const label = labelFor(trainer);
  const name = h("button", { class: "game-name", type: "button" }, label);
  name.addEventListener("click", (event) => {
    event.stopPropagation();
    openDetails(trainer, name);
  });
  const thumbnail = cover(trainer, "list-cover");
  thumbnail.setAttribute("aria-hidden", "true");
  const row = h("tr", null,
    h("td", null, h("div", "row-game", thumbnail, h("div", "list-game-name", name,
      label !== trainer.title ? h("div", "list-secondary", trainer.title) : null))),
    h("td", null, h("div", "list-version", trainer.gameVersion || "—"),
      trainer.updated ? h("div", "list-secondary", trainer.updated) : null),
    h("td", null, h("span", "tag " + statusClass, statusLabel)),
    h("td", null, h("div", "row-actions", quickAction(trainer))));
  row.addEventListener("click", () => openDetails(trainer));
  row.addEventListener("contextmenu", (event) => openTrainerMenu(event, trainer));
  return row;
}

function renderCatalog() {
  const section = el("section", "catalog-view");
  const seg = h("div", { class: "seg", role: "group", "aria-label": "目录视图" });
  for (const [mode, label, ico] of [["cards", "卡片", "grid"], ["list", "列表", "list"]]) {
    const node = h("button", { class: mode === viewMode ? "active" : "", type: "button", "aria-pressed": String(mode === viewMode) }, icon(ico, 13), label);
    node.addEventListener("click", () => {
      viewMode = mode;
      try { localStorage.setItem("trainerdock.viewMode", mode); } catch {}
      render();
      document.querySelector(".catalog-toolbar .seg .active")?.focus();
    });
    seg.append(node);
  }
  const tabs = filters([["all", "全部"], ["favorites", "收藏", favorites.size], ["owned", "已下载", Object.keys(filesByGame).length]], catalogFilter, (key) => {
    catalogFilter = key;
    render();
  });
  section.append(h("div", "catalog-toolbar", tabs, seg));
  if (catalogFilter === "all" && catalog.loading) {
    section.append(h("div", "cards-grid", Array.from({ length: 6 }, () => h("div", "skeleton"))));
    return section;
  }
  if (catalogFilter === "all" && catalog.error) {
    section.append(empty(catalog.error, button("重试", () => loadCatalog(catalog.page), "primary", "refresh")));
    return section;
  }
  const trainers = catalogFilter === "favorites"
    ? [...favorites].map((id) => metadata.get(id)).filter(Boolean)
    : catalogFilter === "owned"
      ? Object.keys(filesByGame).map((id) => metadata.get(Number(id))).filter((trainer) => trainer && !trainer.unresolved)
      : catalog.trainers;
  if (!trainers.length) {
    section.append(empty(catalogFilter === "favorites" ? "还没有收藏的修改器" : catalogFilter === "owned" ? "还没有下载过修改器" : "没有找到修改器",
      $("global-search").value ? button("清空搜索", clearSearch, "secondary") : null));
    return section;
  }
  if (viewMode === "list") {
    const table = h("table", "data-table catalog-table",
      h("colgroup", null, ["game", "version", "status", "actions"].map((column) => h("col", "catalog-col-" + column))),
      h("thead", null, h("tr", null, ["游戏", "版本 / 更新", "状态", "操作"].map((label) => h("th", { scope: "col" }, label)))),
      h("tbody", null, trainers.map(trainerRow)));
    section.append(h("div", "panel-box table-scroll", table));
  } else {
    section.append(h("div", "cards-grid", trainers.map(trainerCard)));
  }
  if (catalogFilter === "all" && (catalog.page > 1 || catalog.hasNext)) {
    const previous = button("上一页", () => loadCatalog(catalog.page - 1));
    const next = button("下一页", () => loadCatalog(catalog.page + 1));
    previous.disabled = catalog.page === 1;
    next.disabled = !catalog.hasNext;
    section.append(h("div", "page-controls", previous, h("span", "muted", "第 " + catalog.page + " 页"), next));
  }
  return section;
}

function clearSearch() {
  $("global-search").value = "";
  $("search-wrap").classList.remove("has-value");
  searchSequence++;
  catalogFilter = "all";
  if (view !== "catalog") switchView("catalog");
  void loadCatalog();
}

/* ----------------------------------------------------------------- library */

async function refreshLibrary() {
  try {
    filesByGame = await invoke("local_library");
    missing = await invoke("missing_files").catch(() => []);
    localError = "";
  } catch (error) {
    localError = String(error);
    return;
  }
  for (const id of latestVersions.keys()) syncUpdate(id);
  for (const id of Object.keys(filesByGame).map(Number)) {
    if (!metadata.has(id)) {
      // A previous install can still be managed offline from its actual filename.
      metadata.set(id, { id, title: filesByGame[id][0].name, unresolved: true });
    }
  }
  dropNotice("missing:");
  for (const entry of missing) {
    if (!metadata.has(entry.id)) metadata.set(entry.id, { id: entry.id, title: entry.name, unresolved: true });
    addNotice("missing:" + entry.id + entry.key, "warn", (metadata.get(entry.id) ? labelFor(metadata.get(entry.id)) : entry.name) + " 的文件不见了",
      "可能被杀毒软件隔离或删除，点击查看处理方法", () => switchView("security"));
  }
}

async function pollRunning() {
  if (document.hidden || !Object.keys(filesByGame).length) return;
  try {
    const next = new Set(await invoke("running_processes"));
    const names = Object.values(filesByGame).flat().map((file) => file.name.toLowerCase());
    const now = new Set(names.filter((name) => next.has(name)));
    const changed = now.size !== running.size || [...now].some((name) => !running.has(name));
    running = now;
    if (changed) {
      render();
      if (selection) renderDetails();
    }
    else updateChrome();
  } catch {
    // Process listing is best effort.
  }
}

function fileArgs(id, file) {
  return { id, key: file.key, rootId: file.rootId };
}

async function launchFile(trainer, file, withGame, panelMode) {
  if (oldVersion(trainer.id, file)) {
    notify("请使用最新版修改器。", "warn");
    return;
  }
  if (panelMode === undefined) {
    const panel = await invoke("trainer_panel", { id: trainer.id });
    if (!panel) throw Error("后台启动仅适用于 Windows。");
    void openDetails(trainer, null, "panel", file, panel);
    if (panel.session || (needsAdmin(panel, file) && !panel.hostElevated)) return;
    panelMode = true;
  }
  if (withGame === undefined) withGame = Boolean(prefs?.gameLinks?.[trainer.id]) && selection?.withGame !== false;
  const result = await invoke("launch_trainer", { ...fileArgs(trainer.id, file), withGame, panelMode });
  if (result.latestRequired) {
    markLatest(trainer.id, result.latestRequired);
    render();
    renderDetails();
    notify(result.latestRequired.downloaded ? "请从最新版文件启动。" : "已发现新版，请先更新。", "warn");
    return;
  }
  notify("已启动 " + labelFor(trainer) + (result.elevated ? "（管理员）" : ""), "success");
  if (result.backup) notify("已自动备份存档。", "info");
  if (result.backupError) notify("存档备份失败：" + result.backupError, "warn");
  if (panelMode && selection?.trainer.id === trainer.id) await refreshTrainerPanel(selection);
  setTimeout(pollRunning, 1500);
}

async function stopFile(trainer, file) {
  await invoke("stop_trainer", fileArgs(trainer.id, file));
  notify("已停止 " + labelFor(trainer), "info");
  await pollRunning();
  if (selection?.trainer.id === trainer.id) renderDetails();
}

async function extractFile(trainer, file) {
  const name = await invoke("extract_local", fileArgs(trainer.id, file));
  notify("已解压：" + name, "success");
  await refreshLibrary();
  render();
  if (selection?.trainer.id === trainer.id) renderDetails();
}

async function removeFile(trainer, file) {
  if (isRunning(file)) {
    notify("请先停止修改器，再删除本地文件。", "warn");
    return;
  }
  if (!(await confirmDialog("删除本地文件", "将删除 " + labelFor(trainer) + " 的这个版本（包含解压出的文件）。", "删除", true))) return;
  await invoke("remove_local_file", fileArgs(trainer.id, file));
  await refreshLibrary();
  saveMetadata();
  render();
  if (selection?.trainer.id === trainer.id) await loadDetails(selection);
}

function launchButton(trainer, file) {
  if (isRunning(file)) return button("停止", () => stopFile(trainer, file), "danger", "stop");
  const latest = updates.get(trainer.id);
  if (latest) return button("更新", () => enqueueDownload(trainer, latest.key), "primary", "up");
  if (oldVersion(trainer.id, file)) {
    return h("span", "tag tag-neutral", "旧版本");
  }
  if (!/\.exe$/i.test(file.name)) return button("解压", () => extractFile(trainer, file), "secondary", "box");
  return button("启动", () => launchFile(trainer, file), "primary", "play");
}

async function scanGames(manual = false) {
  if (scanning) return scanning;
  scanAttempted = true;
  scanning = (async () => {
    try {
      await refreshLibrary();
      localGames = await invoke("scan_games");
      matches.clear();
      let cursor = 0;
      let failed = 0;
      await Promise.all(Array.from({ length: Math.min(3, localGames.length) }, async () => {
        while (cursor < localGames.length) {
          const game = localGames[cursor++];
          const title = normalized(game.title);
          const known = [...metadata.values()].find((trainer) => !trainer.unresolved && normalized(trainer.title) === title);
          try {
            const result = known ? [known] : (await invoke("search", { query: game.title, page: 1 })).trainers;
            const match = result.find((trainer) => normalized(trainer.title) === title);
            if (!match) continue;
            metadata.set(match.id, match);
            matches.set(match.id, game);
          } catch {
            failed++;
          }
        }
      }));
      const summary = "发现 " + localGames.length + " 款本机游戏，匹配 " + matches.size + " 款修改器";
      if (failed) notify(summary + "，" + failed + " 款暂时无法查询。", "warn");
      else if (manual) notify(summary + "。", "info");
    } catch (error) {
      notify(String(error), "error");
    }
  })();
  render();
  await scanning;
  scanning = null;
  render();
}

async function checkUpdates(quiet = false) {
  if (checking) return checking;
  checking = (async () => {
    await refreshLibrary();
    const ids = Object.keys(filesByGame).map(Number);
    let failed = 0;
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(3, ids.length) }, async () => {
      while (index < ids.length) {
        const id = ids[index++];
        try {
          const data = await invoke("details", { id });
          metadata.set(id, data.trainer);
          markLatest(id, data.versions[0]);
        } catch {
          failed++;
        }
      }
    }));
    saveMetadata();
    dropNotice("update:");
    if (prefs?.options?.notifyUpdates !== false) {
      for (const [id, latest] of updates) {
        const trainer = metadata.get(id);
        if (trainer) addNotice("update:" + id + latest.key, "update", labelFor(trainer) + " 有新版本", latest.name, () => openDetails(trainer));
      }
    }
    if (failed && !quiet) notify(failed + " 款修改器暂时无法检查更新。", "error");
    else if (!quiet) notify(updates.size ? "发现 " + updates.size + " 款修改器有新版。" : "已是最新版本。", "success");
  })();
  render();
  await checking;
  checking = null;
  render();
}

function libraryRow(id) {
  const trainer = metadata.get(id);
  if (!trainer) return null;
  const file = preferredFile(id);
  const game = matches.get(id);
  const latest = updates.get(id);
  const [statusLabel, statusClass] = statusOf(id);
  const art = cover(trainer, "list-cover");
  art.setAttribute("aria-hidden", "true");
  const name = h("button", { class: "library-game", type: "button", "data-library-game": id },
    art, h("span", "library-game-label",
      h("strong", null, labelFor(trainer)),
      game ? h("span", "list-secondary", game.platform + (game.version ? " · " + game.version : "")) : null));
  name.onclick = () => void openDetails(trainer, name);
  const version = h("td", "muted", file?.name || "—");
  if (latest) version.append(h("div", null, "新版 " + latest.name));
  const controls = h("div", "row-actions");
  if (file) {
    const remove = button("删除", () => removeFile(trainer, file), "ghost", "trash");
    remove.disabled = isRunning(file);
    remove.title = remove.disabled ? "请先停止修改器" : "删除此版本的本地文件";
    controls.append(quickAction(trainer), remove);
  } else controls.append(quickAction(trainer));
  const row = h("tr", null, h("td", null, name), version, h("td", null, h("span", "tag " + statusClass, statusLabel)), h("td", null, controls));
  row.addEventListener("contextmenu", (event) => openTrainerMenu(event, trainer));
  return row;
}

function renderLibrary() {
  const section = h("section", { "aria-label": "修改器库" });
  const scan = button(scanning ? "扫描中…" : "扫描本机游戏", () => scanGames(true), "primary", "search");
  scan.disabled = Boolean(scanning);
  const owned = Object.keys(filesByGame).length;
  const ids = [...new Set([...Object.keys(filesByGame).map(Number), ...matches.keys(), ...missing.map((entry) => entry.id)])];
  const waiting = ids.length - owned;
  const check = button(checking ? "检查中…" : "检查更新", () => checkUpdates(), "secondary", "refresh");
  check.disabled = Boolean(checking) || !owned;
  const tabs = filters([["all", "全部"], ["owned", "已下载", owned || null], ["missing", "待下载", waiting || null]], libraryFilter, (key) => {
    libraryFilter = key;
    render();
  });
  section.append(h("div", "workspace-toolbar", tabs, h("div", "row-actions",
    button("打开下载目录", () => invoke("open_downloads"), "ghost", "folder"), check, scan)));
  if (localError) section.append(empty(localError, button("重试", async () => { await refreshLibrary(); render(); }, "primary")));
  const visible = ids.filter((id) => libraryFilter === "all" || Boolean(filesByGame[id]) === (libraryFilter === "owned"));
  if (!visible.length) {
    const message = scanning ? "正在匹配本机游戏…"
      : libraryFilter === "owned" ? "还没有已下载的修改器"
        : libraryFilter === "missing" ? "没有匹配到待下载的修改器"
          : "扫描本机游戏，或在发现页下载修改器";
    section.append(empty(message));
    return section;
  }
  const rows = visible.map(libraryRow).filter(Boolean);
  section.append(h("div", "panel-box table-scroll", h("table", "data-table library-table",
    h("thead", null, h("tr", null, ["游戏", "本机版本 / 文件", "状态", "操作"].map((label) => h("th", null, label)))),
    h("tbody", null, rows))));
  return section;
}

/* --------------------------------------------------------------- downloads */

function enqueueDownload(trainer, key = null, silent = false) {
  const current = transfers.get(trainer.id);
  if (current && (current.status === "active" || current.status === "queued")) {
    if (!silent) notify("这个修改器已经在下载队列中。", "info");
    return;
  }
  metadata.set(trainer.id, metadata.get(trainer.id) || trainer);
  transfers.set(trainer.id, { trainer, key, status: "queued", bytes: 0, total: null, speed: 0, queuedAt: Date.now() });
  pumpQueue();
  render();
  if (selection?.trainer.id === trainer.id) renderDetails();
}

function pumpQueue() {
  const limit = prefs?.options?.maxConcurrent || 2;
  let active = [...transfers.values()].filter((task) => task.status === "active").length;
  for (const task of transfers.values()) {
    if (active >= limit) break;
    if (task.status === "queued") {
      active++;
      void runDownload(task);
    }
  }
}

async function runDownload(task) {
  const { trainer, key } = task;
  task.status = "active";
  task.startedAt = Date.now();
  let lastBytes = 0;
  let lastTime = Date.now();
  const progress = new Channel();
  progress.onmessage = ({ bytes, total }) => {
    task.bytes = bytes;
    task.total = total;
    const now = Date.now();
    if (now - lastTime >= 700) {
      task.speed = ((bytes - lastBytes) / (now - lastTime)) * 1000;
      lastBytes = bytes;
      lastTime = now;
    }
    if (view === "downloads") render();
    else updateChrome();
  };
  render();
  try {
    const result = await invoke("download_version", { id: trainer.id, key, progress });
    task.status = "done";
    task.fileName = result.name;
    task.finished = Date.now();
    task.extracted = result.extracted;
    await refreshLibrary();
    dropNotice("update:" + trainer.id);
    saveMetadata();
    addNotice("done:" + trainer.id + task.finished, "done", labelFor(trainer) + " 下载完成", result.extracted ? "已自动解压" : result.name, () => openDetails(trainer));
    notify("已下载 " + labelFor(trainer) + (result.extracted ? "，并已解压" : ""), "success");
    if (result.extractError) notify("解压失败：" + result.extractError, "warn");
    if (selection?.trainer.id === trainer.id) await loadDetails(selection);
  } catch (error) {
    task.error = String(error);
    task.status = task.error === "已取消下载。" ? "cancelled" : "failed";
    if (task.status === "failed") notify(task.error, "error");
  } finally {
    pumpQueue();
    render();
    if (selection?.trainer.id === trainer.id) renderDetails();
  }
}

async function cancelTask(task) {
  if (task.status === "queued") {
    task.status = "cancelled";
    task.error = "已取消下载。";
    render();
    return;
  }
  await invoke("cancel_download", { id: task.trainer.id });
}

function downloadItem(task) {
  const { trainer } = task;
  const percent = task.total ? Math.min(100, Math.round((task.bytes / task.total) * 100)) : null;
  const state = {
    queued: "排队中",
    active: percent != null ? percent + "%" : task.bytes ? fmtBytes(task.bytes) : "正在连接…",
    done: "已保存",
    failed: task.error,
    cancelled: "已取消"
  }[task.status];
  const eta = task.status === "active" && task.total && task.speed > 0 ? "剩余约 " + Math.max(1, Math.round((task.total - task.bytes) / task.speed)) + " 秒" : "";
  const bar = task.status === "active" || task.status === "queued"
    ? h("div", "progress-track", h("div", { class: "progress-fill" + (task.status === "active" ? " animated" : ""), style: "width:" + (percent ?? (task.status === "queued" ? 0 : 8)) + "%" }))
    : null;
  const actions = h("div", "row-actions");
  if (task.status === "active" || task.status === "queued") actions.append(button("取消", () => cancelTask(task), "danger", "x"));
  if (task.status === "failed" || task.status === "cancelled") actions.append(button("重试", () => { transfers.delete(trainer.id); enqueueDownload(trainer, task.key); }, "primary", "refresh"));
  if (task.status === "done") {
    const file = preferredFile(trainer.id);
    if (file) actions.append(launchButton(trainer, file));
    actions.append(button("详情", () => openDetails(trainer), "ghost"));
  }
  const thumb = h("div", "dl-thumb", labelFor(trainer).slice(0, 2));
  return h("div", "dl-item", thumb,
    h("div", "dl-main",
      h("div", "dl-title", labelFor(trainer), h("span", { class: "tag " + ({ done: "tag-green", failed: "tag-red", active: "tag-blue", queued: "tag-neutral", cancelled: "tag-neutral" }[task.status]) }, { queued: "排队", active: "下载中", done: "完成", failed: "失败", cancelled: "已取消" }[task.status])),
      bar,
      h("div", "dl-sub", h("span", null, state), h("span", null, task.status === "active" ? [task.speed ? fmtBytes(task.speed) + "/s" : "", eta].filter(Boolean).join(" · ") : task.total ? fmtBytes(task.total) : ""))),
    actions);
}

function renderDownloads() {
  const section = h("section", { class: "downloads-page", "aria-label": "下载" });
  const tasks = [...transfers.values()].reverse();
  const live = tasks.filter((task) => task.status === "active" || task.status === "queued");
  const finished = tasks.filter((task) => !live.includes(task));
  section.append(h("div", "workspace-toolbar", h("div", "row-actions",
    finished.length ? button("清除已结束", () => {
      for (const [id, task] of transfers) if (task.status !== "active" && task.status !== "queued") transfers.delete(id);
      render();
    }, "ghost") : null,
    button("打开下载目录", () => invoke("open_downloads"), "secondary", "folder"))));
  const speed = live.filter((task) => task.status === "active").reduce((sum, task) => sum + task.speed, 0);
  if (!tasks.length) {
    section.append(empty("当前没有下载任务", button("去发现页", () => switchView("catalog"), "primary")));
    return section;
  }
  if (live.length) section.append(h("div", "panel-box", h("div", "panel-header",
    h("h3", "panel-title", "进行中 (" + live.length + ")"),
    speed > 0 ? h("span", "muted", fmtBytes(speed) + "/s") : null), live.map(downloadItem)));
  if (finished.length) section.append(h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", "已结束 (" + finished.length + ")")), finished.map(downloadItem)));
  return section;
}

/* ---------------------------------------------------------------- security */

async function refreshSecurity() {
  try {
    defender = await invoke("defender_status");
  } catch {
    defender = { available: false, excluded: null, realtime: null, directory: prefs?.downloadDirectory || "", command: "" };
  }
  await refreshLibrary();
  if (defender.available && defender.excluded === false) {
    addNotice("defender", "warn", "下载目录尚未加入 Defender 排除项", "修改器可能被误删，点击查看处理方法", () => switchView("security"));
  } else {
    dropNotice("defender");
  }
  updateChrome();
  if (view === "security") render();
}

function renderSecurity() {
  const section = el("section");
  section.append(heading(pages.security[0], pages.security[1], button("重新检测", refreshSecurity, "secondary", "refresh")));
  const dir = prefs?.downloadDirectory || defender?.directory || "";
  const d = defender?.directory === dir ? defender : null;
  const excluded = d?.excluded;
  const protection = !d ? "检测中" : !d.available ? "未检测到" : d.realtime ? "已开启" : d.realtime === false ? "已关闭" : "状态未知";
  const exclusion = !d ? "检测中" : !d.available ? "不可用" : excluded === true ? "已添加" : excluded === false ? "未添加" : "需授权检测";
  const status = (label, value, color) => h("div", "defender-status-item",
    h("span", "muted", label), h("span", "tag tag-" + color, value));
  const command = d?.command || (dir ? `Add-MpPreference -ExclusionPath '${dir.replace(/'/g, "''")}'` : "");
  const exclude = button("添加下载目录排除项", async () => {
    defender = await invoke("defender_exclude");
    render();
    notify(defender.excluded === false ? "没有检测到排除项，请手动添加。" : "已把下载目录加入 Defender 排除项。", defender.excluded === false ? "warn" : "success");
  }, "secondary", "shieldCheck");
  section.append(h("section", { class: "panel-box defender-panel", "aria-labelledby": "defender-title" },
    h("div", "panel-header", h("h3", { class: "panel-title", id: "defender-title" },
      h("span", "pt-icon", icon("shieldCheck")), "Defender 防误报")),
    h("div", "defender-panel-body",
      h("div", "defender-status",
        status("实时保护", protection, d?.realtime === true ? "green" : d?.realtime === false ? "red" : "neutral"),
        status("下载目录排除项", exclusion, excluded === true ? "green" : excluded === false ? "amber" : "neutral")),
      dir ? h("div", "defender-directory", h("div", null, h("div", "muted", "下载目录"), h("div", "mono", dir)),
        h("div", "row-actions", excluded !== true ? exclude : null,
          button("更改目录", () => changeDownloadDirectory(), "secondary", "folder"))) : null,
      command && excluded !== true ? h("details", "defender-command", h("summary", null, "查看手动添加命令"),
        h("div", "cmd-line", h("span", null, command),
          button("复制", () => navigator.clipboard.writeText(command).then(() => notify("已复制 PowerShell 命令。", "success")), "secondary", "copy"))) : null)));
  section.append(h("div", "stats-grid security-stats",
    statCard("alert", missing.length ? "red" : "green", "疑似被隔离", missing.length),
    statCard("hash", "purple", "已记录校验值", Object.values(filesByGame).flat().length)));
  if (missing.length) {
    const rows = missing.map((entry) => {
      const trainer = metadata.get(entry.id) || { id: entry.id, title: entry.name };
      return h("div", "missing-row",
        h("div", null, h("strong", null, labelFor(trainer)), h("div", { class: "muted", style: "font-size:11.5px" }, entry.name + " · 下载于 " + fmtTime(entry.downloadedAt))),
        h("div", "row-actions", button("重新下载", () => enqueueDownload(trainer, entry.key), "primary", "download")));
    });
    section.append(h("div", "alert-box alert-danger", icon("alert", 18), h("div", null, h("strong", null, "有 " + missing.length + " 个修改器的文件已不在原位置。"), " 这通常是杀毒软件把修改器当作风险文件隔离或删除了。先把下载目录加入排除项，再重新下载。")));
    section.append(h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", "需要处理的文件")), rows));
  }
  const files = Object.entries(filesByGame).flatMap(([id, list]) => list.map((file) => ({ trainer: metadata.get(Number(id)), file }))).filter((entry) => entry.trainer);
  const verifyRows = files.map(({ trainer, file }) => {
    const result = verified.get(trainer.id + ":" + file.key);
    const state = !result ? h("span", "muted", "未校验")
      : result.matches === false ? h("span", "hash-bad", "✕ 与下载时不一致，文件可能被改动")
        : result.matches === true ? h("span", "hash-ok", "✓ 与下载时记录一致") : h("span", "muted", "无下载记录（旧版本下载）");
    return h("div", "missing-row",
      h("div", { style: "min-width:0" }, h("strong", null, labelFor(trainer)), h("div", { class: "mono muted file-hash", style: "font-size:11px" }, result?.sha256 || file.name), state),
      button("校验", async () => {
        verified.set(trainer.id + ":" + file.key, await invoke("verify_local", fileArgs(trainer.id, file)));
        render();
      }, "secondary", "hash"));
  });
  section.append(h("div", "panel-box",
    h("div", "panel-header", h("h3", "panel-title", h("span", "pt-icon", icon("hash")), "文件完整性（SHA-256）"),
      files.length ? button("校验全部", async () => {
        for (const { trainer, file } of files) verified.set(trainer.id + ":" + file.key, await invoke("verify_local", fileArgs(trainer.id, file)));
        render();
        notify("校验完成。", "success");
      }, "primary") : null),
    verifyRows.length ? verifyRows : h("div", { class: "muted", style: "padding:22px;text-align:center" }, "还没有已下载的修改器。")));
  const step = (n, text) => h("div", "step-item", h("span", "step-num", n), h("div", null, text));
  section.append(h("div", "two-col",
    h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", "被误删后如何恢复")), h("div", "step-list",
      step("1", "打开 Windows 安全中心 → 病毒和威胁防护 → 保护历史记录。"),
      step("2", "找到被隔离的修改器，选择「操作」→「还原」或「在设备上允许」。"),
      step("3", "先把下载目录加入排除项，再回到这里点击「重新下载」。"))),
    h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", "修改器没反应怎么办")), h("div", "step-list",
      step("!", "确认 TrainerDock 已获得管理员授权，并检查键盘 NumLock 是否开启。"),
      step("!", "游戏更新后修改器可能失效，请到「修改器库」检查更新。"),
      step("!", "带 EAC / BattlEye 的联机游戏请勿使用修改器，可能导致封号。")))));
  return section;
}

/* ---------------------------------------------------------------- settings */

async function loadSettings() {
  prefs = await invoke("get_settings");
  updateChrome();
  if (view === "settings") render();
}

async function saveOptions(patch) {
  prefs = await invoke("save_options", { options: { ...prefs.options, ...patch } });
  updateChrome();
  pumpQueue();
}

function settingsRow(title, description, ...controls) {
  return h("div", "setting-row",
    h("div", "setting-info", h("h4", null, title), description ? h("p", null, description) : null),
    h("div", "setting-controls", controls));
}

function switchControl(input) {
  return h("label", "switch", input, h("span", "slider"));
}

function toggle(checked, label, onChange) {
  const input = h("input", { type: "checkbox", "aria-label": label });
  input.checked = checked;
  input.addEventListener("change", async () => {
    try {
      await onChange(input.checked);
    } catch (error) {
      input.checked = !input.checked;
      notify(String(error), "error");
    }
  });
  return switchControl(input);
}

function selectControl(value, options, onChange, label) {
  const select = h("select", { class: "select-ctrl", "aria-label": label }, options.map(([val, text]) => h("option", { value: val }, text)));
  select.value = String(value);
  select.addEventListener("change", () => Promise.resolve(onChange(select.value)).catch((error) => notify(String(error), "error")));
  return select;
}

async function changeDownloadDirectory(reset = false) {
  const previous = prefs?.downloadDirectory;
  prefs = await invoke("choose_directory", { reset });
  if (prefs.downloadDirectory === previous) return;
  defender = null;
  render();
  await refreshSecurity();
  if (view !== "security") render();
}

function renderSettings() {
  const section = el("section");
  section.append(heading(pages.settings[0], pages.settings[1]));
  if (!prefs) {
    section.append(empty("正在读取设置…", button("重试", loadSettings, "primary")));
    return section;
  }
  const options = prefs.options;
  const mode = selectControl(prefs.proxyMode, [["system", "系统代理"], ["direct", "直连"], ["custom", "手动代理"]], () => { address.hidden = mode.value !== "custom"; }, "代理模式");
  const address = h("input", { class: "text-input mono", type: "text", placeholder: "http://127.0.0.1:7890", "aria-label": "代理地址", style: "width:210px" });
  address.value = prefs.proxyAddress;
  address.hidden = prefs.proxyMode !== "custom";
  const proxy = () => ({ proxyMode: mode.value, proxyAddress: address.value });
  const panel = (title, ico, ...rows) => h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", h("span", "pt-icon", icon(ico)), title)), rows);
  const stack = h("div", "settings-stack",
    panel("常规", "game",
      settingsRow("开机启动", "登录 Windows 时请求管理员授权，确认后打开 TrainerDock。", toggle(prefs.autoStart, "开机启动", async (value) => {
        await invoke("set_startup", { enabled: value });
        prefs.autoStart = value;
      })),
      settingsRow("界面主题", "暗色或浅色，立即生效。", selectControl(document.body.classList.contains("theme-light") ? "light" : "dark", [["dark", "暗色"], ["light", "浅色"]], (value) => setTheme(value === "light"), "界面主题")),
      settingsRow("关闭窗口时", "选择点击右上角关闭按钮时的行为。", selectControl(options.closeBehavior ?? "ask",
        [["ask", "每次询问"], ["minimize", "最小化到系统托盘"], ["exit", "退出程序"]],
        (value) => saveOptions({ closeBehavior: value }), "关闭窗口时")),
      settingsRow("收到更新通知", "检测到已下载的修改器有新版本时，在通知中心提醒。", toggle(options.notifyUpdates, "更新通知", (value) => saveOptions({ notifyUpdates: value })))),
    panel("下载与网络", "download",
      settingsRow("下载目录", prefs.downloadDirectory,
        button("选择目录", () => changeDownloadDirectory()),
        button("恢复默认", () => changeDownloadDirectory(true), "ghost"),
        button("打开", () => invoke("open_downloads"), "ghost", "folder")),
      settingsRow("同时下载数", "超过的任务会自动排队。", selectControl(options.maxConcurrent, [1, 2, 3, 4, 5].map((n) => [n, n + " 个"]), (value) => saveOptions({ maxConcurrent: Number(value) }), "同时下载数")),
      settingsRow("下载后自动解压 ZIP", "ZIP 解压到同一版本目录，方便直接启动。", toggle(options.autoExtract, "自动解压", (value) => saveOptions({ autoExtract: value }))),
      settingsRow("代理", "用于连接 FLiNG 官网。", mode, address,
        button("测试连接", async () => { await invoke("test_connection", proxy()); notify("可以连接 FLiNG。", "success"); }),
        button("保存代理", async () => { await invoke("save_settings", proxy()); await loadSettings(); notify("已保存代理设置。", "success"); }, "primary"))),
    panel("启动与存档", "play",
      settingsRow("启动前自动备份存档", "需要先在修改器详情里选择该游戏的存档目录。", toggle(options.backupBeforeLaunch, "自动备份", (value) => saveOptions({ backupBeforeLaunch: value }))),
      settingsRow("每款游戏保留自动备份数", "超出后删除最旧的自动备份，手动备份不会被删除。", selectControl(options.backupKeep, [3, 5, 10, 20, 30].map((n) => [n, n + " 份"]), (value) => saveOptions({ backupKeep: Number(value) }), "备份数量"))),
    panel("关于", "shield",
      settingsRow("Trainer 管理器 v" + prefs.version, "FLiNG Trainer 的第三方客户端，修改器版权归原作者所有，仅限单机/离线游戏使用。",
        button("检查应用更新", () => checkForAppUpdate(true), "secondary", "refresh"),
        button("官网", () => invoke("open_home"), "secondary", "folder"), button("快捷键", openHelp, "ghost"))));
  section.append(stack);
  return section;
}

const forcedColors = matchMedia("(forced-colors: active)");

function applyTheme(light) {
  document.body.classList.toggle("theme-light", light);
  const background = getComputedStyle(document.body).getPropertyValue("--bg-sidebar").trim();
  const caption = forcedColors.matches ? null : Number.parseInt(background.slice(1), 16);
  return invoke("set_window_appearance", { light, caption }).catch(console.error);
}

function setTheme(light) {
  void applyTheme(light);
  try { localStorage.setItem("trainerdock.theme", light ? "light" : "dark"); } catch {}
}

/* ----------------------------------------------------------------- details */

async function openDetails(trainer, trigger, tab = "files", panelFile = null, panel = null) {
  closeMenu();
  const inline = view === "library";
  if (selection?.trainer.id !== trainer.id || drawerTrigger?.closest("#detail-drawer")) {
    drawerTrigger = trigger || document.activeElement;
  }
  selection = { trainer, data: null, tab, panelFile, panel, backups: null, withGame: true, inline };
  const drawer = $("detail-drawer");
  if (inline) {
    $("main-content").hidden = true;
    $("main-content").after(drawer);
    drawer.classList.add("drawer-inline");
    drawer.setAttribute("role", "region");
    drawer.removeAttribute("aria-modal");
  } else {
    $("drawer-backdrop").classList.add("open");
  }
  renderDetails();
  $("detail-drawer").focus();
  await Promise.all([loadDetails(selection), refreshTrainerPanel(selection)]);
}

async function loadDetails(current) {
  try {
    const data = await invoke("details", { id: current.trainer.id });
    metadata.set(data.trainer.id, data.trainer);
    if (selection !== current) return;
    current.data = data;
    current.trainer = data.trainer;
    markLatest(data.trainer.id, data.versions[0]);
    saveMetadata();
    render();
  } catch (error) {
    current.error = String(error);
  }
  if (selection === current) renderDetails();
}

function closeDetails(restoreFocus = true) {
  if (!selection) return;
  const { inline, trainer } = selection;
  selection = null;
  const backdrop = $("drawer-backdrop");
  if (inline) {
    const drawer = $("detail-drawer");
    drawer.classList.remove("drawer-inline");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-modal", "true");
    backdrop.append(drawer);
    $("main-content").hidden = false;
  }
  backdrop.classList.remove("open");
  if (restoreFocus) {
    const trigger = drawerTrigger?.isConnected ? drawerTrigger
      : inline ? document.querySelector(`[data-library-game="${trainer.id}"]`) : null;
    (trigger || document.querySelector(".nav-item.active"))?.focus();
  }
  drawerTrigger = null;
}

async function loadBackups() {
  const current = selection;
  if (!current) return;
  try {
    current.backups = await invoke("list_backups", { id: current.trainer.id });
  } catch (error) {
    current.backups = [];
    notify(String(error), "error");
  }
  if (selection === current) renderDetails();
}

function setDrawerTab(tab) {
  selection.tab = tab;
  $("detail-drawer").querySelector(".drawer-body").scrollTop = 0;
  if (tab === "panel") void refreshTrainerPanel(selection);
  if (tab === "saves" && !selection.backups) void loadBackups();
  renderDetails();
}

async function refreshTrainerPanel(current) {
  const request = (current.panelRequest ?? 0) + 1;
  current.panelRequest = request;
  const panel = await invoke("trainer_panel", { id: current.trainer.id }).catch(() => undefined);
  if (selection !== current || current.panelRequest !== request || panel === undefined) return;
  const previous = current.panel?.session;
  const next = panel?.session;
  if (current.panel && panel && previous?.ready === next?.ready &&
      previous?.background === next?.background && previous?.rootId === next?.rootId && previous?.key === next?.key) return;
  if (panel === current.panel) return;
  const hadPanel = Boolean(current.panel);
  current.panel = panel;
  if (!hadPanel || current.tab === "panel") renderDetails();
}

function needsAdmin(panel, file) {
  return prefs?.options?.runAsAdmin || (file?.key === panel.versionKey && panel.requiresAdmin);
}

function trainerPanelTab(current) {
  const { trainer, panel } = current;
  const { session, versionKey, hostElevated } = panel;
  const files = localFiles(trainer.id);
  const selected = current.panelFile && files.find((file) =>
    file.key === current.panelFile.key && file.rootId === current.panelFile.rootId);
  const file = session ? files.find((file) => file.key === session.key && file.rootId === session.rootId)
    : selected || preferredFile(trainer.id);
  const executable = file && /\.exe$/i.test(file.name) ? file : null;
  const archive = file && /\.zip$/i.test(file.name) ? file : null;
  const mapped = (session?.key || file?.key) === versionKey;
  const shortcuts = mapped ? panel.shortcuts : [];
  const title = (mapped && panel.title) || labelFor(trainer);
  const adminRequired = needsAdmin(panel, file) && !hostElevated;
  const latest = latestVersions.get(trainer.id);
  const outdated = file && oldVersion(trainer.id, file);
  const independent = !session && executable && isRunning(executable);
  const status = session ? (!session.ready ? "已启动，正在等待窗口…" : session.background ? "修改器在后台运行" : "原窗口已打开")
    : independent ? "原窗口正在运行" : outdated ? "当前是旧版本"
      : executable ? "可从面板启动" : archive ? "待解压" : "待下载";
  const controls = h("div", "trainer-panel-actions");
  const update = async (action, control) => {
    control.disabled = true;
    try { await action(); }
    finally {
      control.disabled = false;
      await refreshTrainerPanel(current);
    }
  };
  if (session) {
    const show = button(session.background ? "显示原窗口" : "转入后台", () => update(
      () => invoke("set_trainer_panel_background", { id: trainer.id, background: !session.background }), show), "secondary");
    const stop = button("关闭修改器", () => update(async () => {
      await invoke("stop_trainer", { id: trainer.id, key: session.key, rootId: session.rootId });
    }, stop), "ghost", "stop");
    show.disabled = !session.ready;
    controls.append(show, stop);
  } else if (independent) {
    controls.append(button("停止", () => stopFile(trainer, executable), "danger", "stop"));
  } else if (outdated) {
    controls.append(updates.has(trainer.id)
      ? button("更新", () => enqueueDownload(trainer, latest.key), "primary", "up")
      : button("查看最新版", () => setDrawerTab("files"), "secondary"));
  } else if (executable) {
    const start = button("在后台启动", () => update(() => launchFile(trainer, executable, undefined, true), start), "primary", "play");
    start.disabled = Boolean(adminRequired);
    controls.append(start, button("启动原窗口", () => launchFile(trainer, executable, undefined, false), "ghost"));
  } else if (archive) {
    const extract = button("解压", () => update(() => extractFile(trainer, archive), extract), "primary", "box");
    controls.append(extract);
  } else {
    controls.append(button("查看下载版本", () => setDrawerTab("files"), "secondary"));
  }
  const feedback = h("p", { class: "trainer-panel-feedback muted", role: "status" });
  const rows = shortcuts.map(({ label, key }) => {
    const trigger = button("触发", async () => {
      trigger.disabled = true;
      try {
        await invoke("trigger_trainer_panel_shortcut", { id: trainer.id, key });
        feedback.textContent = "已发送 Num " + key + "。";
      } catch (error) {
        feedback.textContent = String(error);
      } finally {
        trigger.disabled = !session?.background;
      }
    }, "secondary");
    trigger.disabled = !session?.background;
    trigger.setAttribute("aria-label", "触发" + label);
    return h("li", "trainer-shortcut", h("span", null, label), h("kbd", "kbd", "Num " + key), trigger);
  });
  const guidance = independent ? "停止原窗口后即可在后台启动。"
    : outdated && !session ? "请先更新或切换到最新版本。"
      : adminRequired && !session ? "在 Windows 中右键 TrainerDock，选择「以管理员身份运行」，即可使用后台控制。"
        : shortcuts.length ? "打开 Num Lock 后可在这里触发快捷键。功能状态与数值请在原窗口查看。"
          : "使用修改器自己的快捷键。点「显示原窗口」可以查看全部功能。";
  return h("section", { class: "trainer-panel", "aria-label": "修改器控制面板" },
    h("div", "trainer-panel-header",
      h("div", null, h("h3", null, title), h("p", { class: "muted", role: "status" }, status)),
      controls),
    h("p", "trainer-panel-guidance muted", guidance),
    rows.length ? h("ul", "trainer-shortcuts", rows) : null,
    feedback);
}

function filesTab(trainer, data) {
  const body = h("div");
  const files = localFiles(trainer.id);
  const linked = prefs?.gameLinks?.[trainer.id];
  const game = localGames.find((entry) => entry.id === linked) || matches.get(trainer.id);
  body.append(h("div", "drawer-section", h("h3", null, "本机游戏"),
    h("div", "file-card",
      game ? h("div", null, h("strong", null, game.title), h("span", { class: "tag tag-green", style: "margin-left:8px" }, game.platform)) : h("div", "muted", linked ? "已关联游戏，重新扫描后可显示详情。" : "尚未关联本机游戏。关联后可以随修改器一起启动游戏。"),
      h("div", { class: "field-row", style: "margin-top:10px" },
        selectControl(linked || "", [["", "不关联"], ...localGames.map((entry) => [entry.id, entry.title + " · " + entry.platform])], async (value) => {
          prefs = await invoke("link_game", { id: trainer.id, game: value || null });
          renderDetails();
        }, "关联本机游戏"),
        button(scanning ? "扫描中…" : "扫描本机游戏", () => scanGames(true), "secondary", "search")),
      linked ? h("div", "row-actions", button("单独启动游戏", () => invoke("launch_game", { id: trainer.id }), "secondary", "game")) : null)));
  body.append(h("h3", { style: "margin:0 0 8px;font-size:13px" }, "本地文件"));
  if (!files.length) body.append(h("p", "muted", "还没有下载这个修改器。"));
  for (const file of files) {
    const hash = h("div", "mono muted file-hash");
    const result = verified.get(trainer.id + ":" + file.key);
    if (result) hash.textContent = result.sha256;
    const runningNow = isRunning(file);
    const card = h("div", "file-card",
      h("div", { style: "display:flex;justify-content:space-between;gap:10px;align-items:flex-start" },
        h("div", { style: "min-width:0" }, h("strong", { style: "overflow-wrap:anywhere" }, file.name), h("div", { class: "muted", style: "font-size:11.5px" }, fmtBytes(file.size))),
        h("span", "tag " + (runningNow ? "tag-green" : "tag-neutral"), runningNow ? "运行中" : /\.exe$/i.test(file.name) ? "可启动" : "压缩包")),
      hash,
      h("div", "row-actions", launchButton(trainer, file),
        button("打开位置", () => invoke("show_local_file", fileArgs(trainer.id, file)), "secondary", "folder"),
        button("SHA-256", async () => {
          const out = await invoke("verify_local", fileArgs(trainer.id, file));
          verified.set(trainer.id + ":" + file.key, out);
          hash.textContent = out.sha256 + (out.matches === true ? "  ✓ 与下载时一致" : out.matches === false ? "  ✕ 与下载时不一致" : "");
          hash.className = "mono file-hash " + (out.matches === false ? "hash-bad" : out.matches === true ? "hash-ok" : "muted");
        }, "secondary", "hash"),
        button("删除", () => removeFile(trainer, file), "danger", "trash")));
    body.append(card);
  }
  if (files.some((file) => /\.exe$/i.test(file.name)) && linked) {
    const input = h("input", { type: "checkbox" });
    input.checked = selection.withGame;
    input.addEventListener("change", () => { selection.withGame = input.checked; });
    body.append(h("label", { class: "muted", style: "display:flex;gap:6px;align-items:center;font-size:12px;margin-bottom:12px" }, input, "启动修改器时同时启动关联的游戏"));
  }
  body.append(h("h3", { style: "margin:14px 0 8px;font-size:13px" }, "官网下载"));
  if (!data) {
    body.append(h("p", "muted", selection.error || "正在读取版本…"));
  } else {
    if (!data.versions.length) body.append(h("p", "muted", "没有找到独立版。"));
    data.versions.forEach((version, index) => {
      body.append(h("div", "version-row",
        h("div", null, h("strong", null, version.name), index === 0 ? h("span", { class: "tag tag-blue", style: "margin-left:6px" }, "最新") : null,
          h("p", { class: "muted", style: "margin:2px 0 0;font-size:11.5px" }, [version.date, version.size].filter(Boolean).join(" · "))),
        version.downloaded ? h("span", "tag tag-green", "已下载") : button("下载", () => enqueueDownload(trainer, version.key), "primary", "download")));
    });
    if (data.hasAuto) body.append(h("div", { style: "margin-top:10px" }, button("在官网查看自动更新版", () => invoke("open_source", { id: trainer.id }), "ghost", "folder")));
  }
  return body;
}

function savesTab(trainer) {
  const body = h("div");
  const folder = prefs?.saveDirectories?.[trainer.id];
  body.append(h("div", "alert-box alert-info", icon("save", 18), h("div", null, h("strong", null, "为什么要备份存档？"),
    " 修改任务道具或资源可能导致坏档。选择存档目录后，启动修改器前会自动备份，可随时还原。")));
  body.append(h("div", "drawer-section", h("h3", null, "存档目录"), h("div", "field-row",
    h("input", { class: "text-input mono", readonly: true, value: folder || "", placeholder: "尚未选择存档目录" }),
    button("选择", async () => { prefs = await invoke("choose_save_directory", { id: trainer.id, reset: false }); renderDetails(); }),
    folder ? button("清除", async () => { prefs = await invoke("choose_save_directory", { id: trainer.id, reset: true }); renderDetails(); }, "ghost") : null)));
  const list = selection.backups;
  body.append(h("div", "drawer-section",
    h("div", { style: "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px" }, h("h3", { style: "margin:0" }, "备份 (" + (list ? list.length : "…") + ")"),
      h("div", "row-actions",
        button("打开备份目录", () => invoke("open_backups", { id: trainer.id }), "ghost", "folder"),
        (() => { const node = button("立即备份", async () => { await invoke("create_backup", { id: trainer.id }); notify("已备份存档。", "success"); await loadBackups(); }, "primary", "save"); node.disabled = !folder; return node; })())),
    list == null ? h("p", "muted", "正在读取…") : !list.length ? h("p", "muted", "还没有备份。") : list.map((backup) => h("div", "backup-row",
      h("div", null, h("strong", null, fmtTime(backup.created)), h("span", { class: "tag " + (backup.kind === "auto" ? "tag-blue" : backup.kind === "restore" ? "tag-amber" : "tag-neutral"), style: "margin-left:8px" }, { auto: "自动", manual: "手动", restore: "还原前" }[backup.kind]),
        h("div", { class: "muted", style: "font-size:11.5px" }, fmtBytes(backup.size))),
      h("div", "row-actions",
        button("还原", async () => {
          if (!(await confirmDialog("还原存档", "当前存档会先自动备份一份，然后用这个备份覆盖。", "还原"))) return;
          await invoke("restore_backup", { id: trainer.id, name: backup.name });
          notify("已还原存档。", "success");
          await loadBackups();
        }, "secondary", "refresh"),
        iconButton("trash", "删除备份", async () => { await invoke("delete_backup", { id: trainer.id, name: backup.name }); await loadBackups(); }))))));
  return body;
}

function renderDetails() {
  if (!selection) return;
  const { trainer, data, tab, inline } = selection;
  const [statusLabel, statusClass] = statusOf(trainer.id);
  const fav = favorites.has(trainer.id);
  const art = cover(trainer);
  const heroActions = h("div", "drawer-hero-actions",
    iconButton("star", fav ? "取消收藏" : "收藏", () => toggleFavorite(trainer.id), "secondary"),
    iconButton("more", "更多操作", (event) => openTrainerMenu(event, trainer), "secondary"),
    iconButton("x", inline ? "返回修改器库 (Esc)" : "关闭 (Esc)", () => closeDetails(), "secondary"));
  art.style.position = "relative";
  const hero = h("div", "drawer-hero", art, heroActions);
  const title = h("div", "drawer-title", h("div", { style: "min-width:0" },
    h("h2", null, labelFor(trainer)),
    h("div", "badges-row", h("span", "tag " + statusClass, statusLabel),
      trainer.gameVersion ? h("span", "tag tag-neutral", "游戏 " + trainer.gameVersion) : null,
      trainer.updated ? h("span", "tag tag-neutral", "更新 " + trainer.updated) : null,
      trainer.options ? h("span", "tag tag-neutral", trainer.options + " 项功能") : null,
      (trainer.platforms || []).map((name) => h("span", "tag tag-neutral", name)))),
    h("div", "row-actions", quickAction(trainer), button("官网原帖", () => invoke("open_source", { id: trainer.id }), "ghost", "folder")));
  const sections = [["files", "文件与启动"], ["saves", "存档备份"]];
  if (selection.panel && (selection.panel.session || localFiles(trainer.id).length || tab === "panel")) sections.splice(1, 0, ["panel", "控制面板"]);
  const tabs = h("div", "drawer-tabs", sections.map(([key, label]) => {
    const node = h("button", { class: "drawer-tab" + (tab === key ? " active" : ""), type: "button", "aria-pressed": String(tab === key) }, label);
    node.addEventListener("click", () => setDrawerTab(key));
    return node;
  }));
  const drawer = $("detail-drawer");
  const activeTab = tab === "panel" && selection.panel;
  const scroll = drawer.querySelector(".drawer-body")?.scrollTop ?? 0;
  const body = h("div", "drawer-body", activeTab ? trainerPanelTab(selection) : tab === "saves" ? savesTab(trainer) : filesTab(trainer, data));
  drawer.classList.toggle("drawer-with-panel", Boolean(activeTab));
  const focusedShortcut = activeTab && drawer.contains(document.activeElement)
    ? document.activeElement.getAttribute("aria-label") : null;
  drawer.replaceChildren(hero, title, tabs, body);
  if (focusedShortcut) {
    [...body.querySelectorAll("button[aria-label]")].find((node) => node.getAttribute("aria-label") === focusedShortcut)?.focus({ preventScroll: true });
  }
  body.scrollTop = scroll;
}

/* -------------------------------------------------------------------- init */

$("global-search").oninput = () => {
  clearTimeout(searchTimer);
  searchSequence++;
  catalogFilter = "all";
  $("search-wrap").classList.toggle("has-value", $("global-search").value.length > 0);
  if (view !== "catalog") switchView("catalog");
  searchTimer = setTimeout(() => void loadCatalog(), 320);
};
$("search-clear").onclick = clearSearch;
for (const tab of document.querySelectorAll(".nav-item")) tab.onclick = () => switchView(tab.dataset.tab);
$("drawer-backdrop").onclick = (event) => {
  if (event.target === $("drawer-backdrop")) closeDetails();
};
$("modal-backdrop").onclick = (event) => {
  if (event.target === $("modal-backdrop") && !$("modal").querySelector(".modal-close")?.hidden) closeModal();
};
$("theme").onclick = () => setTheme(!document.body.classList.contains("theme-light"));
$("btn-help").onclick = openHelp;
$("btn-notif").onclick = (event) => {
  event.stopPropagation();
  openNotifications();
};
$("btn-collapse").onclick = toggleSidebar;
$("refresh-menu").onclick = (event) => {
  const control = event.currentTarget;
  if (control.getAttribute("aria-expanded") === "true") {
    closeMenu();
    return;
  }
  openMenu(event, [
    { label: "刷新发现页", action: refreshCatalog },
    appUpdate
      ? { label: "查看 v" + appUpdate.version + " 更新", action: showAppUpdate }
      : { label: "检查应用更新", action: () => checkForAppUpdate(true) }
  ], control);
};
$("ctx-menu").addEventListener("keydown", (event) => {
  const control = $("refresh-menu");
  if (control.getAttribute("aria-expanded") !== "true") return;
  if (event.key === "Tab") {
    closeMenu();
    control.focus();
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    (event.target.nextElementSibling || event.target.previousElementSibling)?.focus();
  }
});
$("notif-popover").addEventListener("click", (event) => event.stopPropagation());
document.addEventListener("click", () => {
  closeMenu();
  closeNotifications();
});

function toggleSidebar() {
  const collapsed = $("app-shell").classList.toggle("sidebar-collapsed");
  syncSidebarButton(collapsed);
  try { localStorage.setItem("trainerdock.sidebar", collapsed ? "1" : "0"); } catch {}
}

function syncSidebarButton(collapsed) {
  const control = $("btn-collapse");
  control.setAttribute("aria-expanded", String(!collapsed));
  const label = collapsed ? "展开侧边栏" : "折叠侧边栏";
  control.setAttribute("aria-label", label);
  control.title = label + " (Ctrl+B)";
}

const appWindow = window.__TAURI__.window?.getCurrentWindow();
if (appWindow) {
  const maximize = $("window-maximize");
  const syncMaximize = async () => {
    const maximized = await appWindow.isMaximized();
    document.body.classList.toggle("window-maximized", maximized);
    const label = maximized ? "还原窗口" : "最大化";
    maximize.setAttribute("aria-label", label);
    maximize.title = label;
  };
  const windowError = (error) => notify(String(error), "error");
  $("window-minimize").onclick = () => appWindow.minimize().catch(windowError);
  maximize.onclick = () => appWindow.toggleMaximize().then(syncMaximize).catch(windowError);
  $("window-close").onclick = () => appWindow.close().catch(windowError);
  void appWindow.onCloseRequested(async (event) => {
    if ($("modal-backdrop").classList.contains("open")) {
      event.preventDefault();
      return;
    }
    const behavior = prefs?.options?.closeBehavior;
    if (behavior === "exit") return;
    event.preventDefault();
    if (behavior === "minimize") {
      await invoke("hide_to_tray").catch(windowError);
      return;
    }
    const remember = h("input", { id: "remember-close-choice", type: "checkbox", role: "switch", disabled: !prefs });
    const choose = async (choice) => {
      const modal = $("modal");
      const dismiss = modal.querySelector(".modal-close");
      dismiss.hidden = true;
      minimize.disabled = quit.disabled = true;
      try {
        if (remember.checked) await saveOptions({ closeBehavior: choice });
        closeModal();
        if (choice === "minimize") await invoke("hide_to_tray");
        else await appWindow.destroy();
      } finally {
        dismiss.hidden = false;
        minimize.disabled = quit.disabled = false;
      }
    };
    const minimize = button("最小化到系统托盘", () => choose("minimize"), "primary");
    const quit = button("退出程序", () => choose("exit"), "secondary");
    openModal({
      title: "关闭 TrainerDock",
      size: "modal-update",
      brand: true,
      body: h("div", "close-choice",
        h("p", "muted", "收起后下载会继续，点击任务栏右下角的 TrainerDock 托盘图标可恢复窗口。"),
        h("div", "close-remember", h("label", { for: remember.id }, "记住我的选择"), switchControl(remember))),
      footer: [quit, minimize]
    });
  }).catch(windowError);
  void appWindow.onResized(() => void syncMaximize().catch(console.error)).catch(console.error);
  void syncMaximize().catch(console.error);
} else {
  document.querySelector(".window-controls").hidden = true;
}

let appUpdate;
let promptedAppUpdateVersion;
let appUpdateInstalling = false;
let appUpdateChecking = false;

async function checkForAppUpdate(manual = false) {
  if (appUpdateChecking || appUpdateInstalling || document.hidden) return;
  appUpdateChecking = true;
  try {
    appUpdate = await invoke("check_app_update");
    const control = $("refresh-menu");
    $("app-update-dot").hidden = !appUpdate;
    control.title = appUpdate ? "刷新与更新（v" + appUpdate.version + " 可用）" : "刷新与更新";
    control.setAttribute("aria-label", control.title);
    if (manual && !appUpdate) notify("TrainerDock 已是最新版本。", "success");
  } catch (error) {
    if (manual) notify(String(error), "error");
    console.warn(error);
    return;
  } finally {
    appUpdateChecking = false;
  }
  if (appUpdate && (manual || appUpdate.version !== promptedAppUpdateVersion)) await showAppUpdate();
}

async function showAppUpdate() {
  if (!appUpdate || appUpdateInstalling || appUpdateChecking || $("modal-backdrop").classList.contains("open")) return;
  const { version, notes } = appUpdate;
  promptedAppUpdateVersion = version;
  appUpdateInstalling = true;
  const control = $("refresh-menu");
  const restoreFocus = document.activeElement === control || $("ctx-menu").contains(document.activeElement);
  closeMenu();
  try {
    const changes = (notes ?? "").split(/\r?\n/)
      .map((line) => line.trim().replace(/^[-*]\s+/, "")).filter(Boolean);
    if (!(await confirmDialog(
      "TrainerDock v" + version + " 更新内容",
      changes.length ? h("ul", "app-update-notes", changes.map((line) => h("li", null, line))) : "此版本暂无更新说明。",
      "立即更新",
      false,
      "稍后更新"
    ))) return;

    const status = h("p", { class: "app-update-status", role: "status" }, "正在连接更新服务器");
    const amount = h("span", { class: "app-update-amount", "aria-hidden": "true", hidden: true });
    const percentage = h("span", { class: "app-update-percentage", "aria-hidden": "true", hidden: true });
    const bar = h("progress", { "aria-label": "应用更新下载进度" });
    const hint = h("p", "app-update-hint", "安装完成后，TrainerDock 会自动重新打开。");
    openModal({
      title: "正在更新 TrainerDock",
      sub: "升级到 v" + version,
      size: "modal-update",
      brand: true,
      dismissible: false,
      body: h("div", "app-update-detail",
        h("div", "app-update-status-row", status, percentage),
        h("div", "app-update-track", bar),
        amount,
        hint)
    });
    const progress = new Channel();
    progress.onmessage = ({ stage, downloaded, total }) => {
      if (stage === "downloading") {
        if (status.textContent !== "正在下载安装包") status.textContent = "正在下载安装包";
        amount.hidden = false;
        amount.textContent = total > 0
          ? fmtBytes(downloaded) + " / " + fmtBytes(total)
          : "已下载 " + fmtBytes(downloaded);
        percentage.hidden = !(total > 0);
        if (total > 0) {
          bar.max = total;
          bar.value = Math.min(downloaded, total);
          percentage.textContent = Math.floor(bar.value * 100 / total) + "%";
        } else {
          bar.removeAttribute("value");
        }
      } else if (stage === "verifying" || stage === "installing") {
        bar.removeAttribute("value");
        percentage.hidden = true;
        amount.hidden = true;
        status.textContent = stage === "verifying" ? "正在校验安装包签名" : "正在打开安装程序";
      }
    };
    try {
      await invoke("install_app_update", { version, progress });
    } catch (error) {
      closeModal();
      notify(String(error), "error");
    }
  } finally {
    appUpdateInstalling = false;
    if (restoreFocus) control.focus();
  }
}

document.addEventListener("keydown", (event) => {
  const key = event.key.toLowerCase();
  if (event.key === "Escape") {
    if ($("modal-backdrop").classList.contains("open")) {
      if (!$("modal").querySelector(".modal-close")?.hidden) closeModal();
    }
    else if ($("ctx-menu").classList.contains("open") || $("notif-popover").classList.contains("open")) {
      const fromRefresh = $("refresh-menu").getAttribute("aria-expanded") === "true";
      closeMenu();
      closeNotifications();
      if (fromRefresh) $("refresh-menu").focus();
    } else closeDetails();
  }
  if ((event.ctrlKey || event.metaKey) && key === "k") {
    event.preventDefault();
    $("global-search").focus();
  }
  if (event.ctrlKey && key === "b") {
    event.preventDefault();
    toggleSidebar();
  }
  if (event.ctrlKey && event.shiftKey && key === "l") {
    event.preventDefault();
    setTheme(!document.body.classList.contains("theme-light"));
  }
  if (event.ctrlKey && /^[1-5]$/.test(event.key)) {
    event.preventDefault();
    switchView(tabOrder[Number(event.key) - 1]);
  }
  if (event.key === "F1") {
    event.preventDefault();
    if (!$("modal-backdrop").classList.contains("open")) openHelp();
  }
  if (event.key === "F5") {
    event.preventDefault();
    closeMenu();
    void refreshCatalog();
  }
});

let lightTheme = false;
try {
  lightTheme = localStorage.getItem("trainerdock.theme") === "light";
  if (localStorage.getItem("trainerdock.sidebar") === "1") $("app-shell").classList.add("sidebar-collapsed");
} catch {}
syncSidebarButton($("app-shell").classList.contains("sidebar-collapsed"));
void applyTheme(lightTheme);
forcedColors.addEventListener("change", () => {
  void applyTheme(document.body.classList.contains("theme-light"));
});

void (async () => {
  await loadSettings().catch((error) => notify(String(error), "error"));
  await refreshLibrary();
  render();
  void loadCatalog();
  void pollRunning();
  void invoke("defender_status").then((status) => {
    defender = status;
    if (status.available && status.excluded === false) {
      addNotice("defender", "warn", "下载目录尚未加入 Defender 排除项", "修改器可能被误删，点击查看处理方法", () => switchView("security"));
    }
    updateChrome();
  }).catch(() => {
    defender = { available: false, excluded: null, realtime: null, directory: "", command: "" };
    updateChrome();
  });
  if (Object.keys(filesByGame).length) void checkUpdates(true);
})();
setInterval(pollRunning, 6000);
void checkForAppUpdate();
setInterval(checkForAppUpdate, 60 * 60 * 1000);
setInterval(() => {
  if (selection?.panel && !document.hidden) void refreshTrainerPanel(selection);
}, 1000);
