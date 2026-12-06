"use strict";

const { invoke, Channel } = window.__TAURI__.core;
const tauriEvent = window.__TAURI__.event;
const syncChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("trainerdock.sync") : null;
const panelActions = createPanelFeedback(syncChannel, ({ id, instanceId, field, checked }) => {
  if (selection?.trainer.id !== id || selection.panel?.session?.instanceId !== instanceId) return;
  const row = selection.nativeControls?.find((item) => JSON.stringify([item.key, item.label]) === field);
  if (row && row.checked !== checked) {
    row.checked = checked;
    if (selection.tab === "panel") renderDetails();
  }
});
const $ = (id) => document.getElementById(id);

const pages = {
  catalog: ["发现", "FLiNG 最近更新的修改器"],
  library: ["库", "已下载的修改器与匹配到的本机游戏"],
  downloads: ["下载", "下载队列与已保存的文件"],
  security: ["安全与防误报"],
  settings: ["设置"]
};
const tabOrder = ["catalog", "library", "downloads", "security", "settings"];
const storageKey = "trainerdock.library.v1";
const metadata = new Map();
const favorites = new Set();
const coverCache = new Map();
const resolvedCovers = new Map();
const cachedOptionsMap = new Map();
const recentPlayed = new Map();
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
let catalogPlatform = "all";
let libraryFilter = "all";
let viewMode = "cards";
let libraryViewMode = "list";
const matchCache = new Map();
const pinnedControls = new Map();
const trainerPresets = new Map();
let activePanelSession = null;
let overlayShown = false;
const trainerStops = new Map();
const startingTogether = new Set();
let runningRead = 0;
let activeRead = 0;
let hideInstalledRecommend = false;
let prefs = null;
let selection = null;
let drawerTrigger = null;
let searchSequence = 0;
let catalogQuery = "";
let scanning;
let checking;
let scanAttempted = false;

try {
  for (const entry of JSON.parse(localStorage.getItem(storageKey) || "[]")) {
    if (!Number.isSafeInteger(entry.trainer?.id)) continue;
    metadata.set(entry.trainer.id, entry.trainer);
    if (entry.favorite) favorites.add(entry.trainer.id);
  }
  viewMode = localStorage.getItem("trainerdock.viewMode") === "list" ? "list" : "cards";
  libraryViewMode = localStorage.getItem("trainerdock.libraryViewMode") === "cards" ? "cards" : "list";
  for (const [gameKey, id] of JSON.parse(localStorage.getItem("trainerdock.matchCache.v1") || "[]")) {
    if (typeof gameKey === "string" && Number.isSafeInteger(id)) matchCache.set(gameKey, id);
  }
  for (const [id, list] of JSON.parse(localStorage.getItem("trainerdock.pinnedControls.v1") || "[]")) {
    if (Number.isSafeInteger(id) && Array.isArray(list)) pinnedControls.set(id, new Set(list));
  }
  for (const [id, cfg] of JSON.parse(localStorage.getItem("trainerdock.presets.v1") || "[]")) {
    if (Number.isSafeInteger(id) && cfg && Array.isArray(cfg.items)) trainerPresets.set(id, cfg);
  }
  for (const [id, opts] of JSON.parse(localStorage.getItem("trainerdock.optionsCache.v1") || "[]")) {
    if (Number.isSafeInteger(id) && Array.isArray(opts) && opts.length) cachedOptionsMap.set(id, opts);
  }
  for (const [id, ts] of JSON.parse(localStorage.getItem("trainerdock.recentPlayed.v1") || "[]")) {
    if (Number.isSafeInteger(id) && Number.isFinite(ts)) recentPlayed.set(id, ts);
  }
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
  stop: '<rect x="6" y="6" width="12" height="12" rx="1" fill="currentColor" stroke="none"/>',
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
  external: '<path d="M13 5H6a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7"/><path d="M14 10l7-7m-5 0h5v5"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  box: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  game: '<rect x="2" y="6" width="20" height="12" rx="4"/><line x1="6" y1="12" x2="10" y2="12"/><line x1="8" y1="10" x2="8" y2="14"/><circle cx="15.5" cy="11" r=".8"/><circle cx="17.5" cy="13" r=".8"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  pip: '<rect x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="10" width="8" height="7" rx="1.5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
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

function normalized(title) {
  return String(title || "").normalize("NFKC").toLowerCase().replace(/[™®©]/g, "").replace(/[^\p{Letter}\p{Number}]/gu, "");
}

function stripEdition(norm) {
  return norm.replace(/(directorscut|thecompleteedition|completeedition|ultimateedition|deluxeedition|gameoftheyearedition|gotyedition|specialedition|anniversaryedition|definitiveedition|remastered|intergrade|scholarofthefirstsin|stayhuman)+$/g, "") || norm;
}

function sameGame(a, b) {
  const na = normalized(a);
  const nb = normalized(b);
  if (!na || !nb) return false;
  return na === nb || stripEdition(na) === stripEdition(nb);
}

const titleIndex = new Map();
const strippedTitleIndex = new Map();
const translatedOptions = new Map();
try {
  for (const [label, chinese] of JSON.parse(localStorage.getItem("trainerdock.optionTranslations") || "[]")) {
    if (typeof label === "string" && typeof chinese === "string") translatedOptions.set(label, chinese);
  }
} catch {}
const searchTitles = gameTitles.map(([english, chinese, siteTitle = english]) => {
  for (const name of [english, siteTitle]) {
    const key = normalized(name);
    if (!titleIndex.has(key)) titleIndex.set(key, chinese);
    const stripped = stripEdition(key);
    if (stripped && !strippedTitleIndex.has(stripped)) strippedTitleIndex.set(stripped, chinese);
  }
  return { english: siteTitle, chinese: normalized(chinese) };
});
for (const [english, chinese] of aliases) {
  const key = normalized(english);
  titleIndex.set(key, chinese);
  strippedTitleIndex.set(stripEdition(key), chinese);
}

function labelFor(trainer) {
  const key = normalized(trainer.title);
  return titleIndex.get(key) || strippedTitleIndex.get(stripEdition(key)) || trainer.title;
}

function matchesLocalFilter(trainer, query, extra = "") {
  if (!query) return true;
  const q = normalized(query);
  if (!q) return true;
  const alias = aliases.find(([en]) => sameGame(en, trainer.title));
  return [trainer.title, labelFor(trainer), alias?.[2] || "", extra].some((part) => normalized(part).includes(q));
}

function searchTerms(query) {
  if (!query) return [""];
  const key = normalized(query);
  const alias = aliases.find(([, , terms]) => terms.toLowerCase().split(/\s+/).includes(query.toLowerCase()));
  if (alias) return [alias[0]];
  if (!/\p{Script=Han}/u.test(key)) return [query];

  const matches = searchTitles.filter((title) => title.chinese.includes(key));
  const exact = matches.filter((title) => title.chinese === key);
  const titles = [...new Set((exact.length ? exact : matches)
    .sort((a, b) => Number(b.chinese.startsWith(key)) - Number(a.chinese.startsWith(key))
      || a.chinese.length - b.chinese.length)
    .map((title) => title.english))];
  if (titles.length === 1) return titles;
  if (titles.length > 1) {
    const words = titles.map((title) => title.split(/\s+/));
    const first = words[0];
    const end = first.findIndex((word, index) => words.some((parts) => normalized(parts[index] || "") !== normalized(word)));
    const prefix = end < 0 ? first : first.slice(0, end);
    if (prefix.some((word) => /^(?!the$|and$)[a-z0-9]{3,}$/i.test(normalized(word)))) {
      return [prefix.join(" ").replace(/[:：,–-]+$/, "")];
    }
    return titles.slice(0, 5);
  }
  const contained = searchTitles.filter((title) => title.chinese.length > 1 && key.includes(title.chinese))
    .sort((a, b) => b.chinese.length - a.chinese.length)[0];
  const local = aliases.find(([, chinese]) => normalized(chinese).includes(key));
  return [contained?.english || local?.[0] || query];
}

async function toggleFavorite(trainer) {
  if (favorites.has(trainer.id)) {
    if ($("modal-backdrop").classList.contains("open")) return;
    if (!(await confirmDialog("取消收藏", "要取消收藏「" + labelFor(trainer) + "」吗？", "取消收藏", false, "保留收藏"))) return;
    favorites.delete(trainer.id);
  } else {
    favorites.add(trainer.id);
  }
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
    const item = h("button", { class: "notif-item" + (notice.read ? "" : " unread"), type: "button" },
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
  pop.querySelector("button").focus();
}

function closeNotifications() {
  $("notif-popover").classList.remove("open");
}

/* ----------------------------------------------------------- menu & modal */

let menuTrigger;

function openMenu(event, items) {
  event.preventDefault();
  event.stopPropagation();
  closeNotifications();
  menuTrigger = event.target.closest("button") || document.activeElement;
  const menu = $("ctx-menu");
  menu.replaceChildren();
  for (const item of items) {
    if (item === "-") {
      menu.append(document.createElement("hr"));
      continue;
    }
    const node = h("button", { class: item.danger ? "danger" : "", role: "menuitem", type: "button", disabled: item.disabled }, h("span", null, item.label));
    node.addEventListener("click", () => {
      closeMenu(true);
      Promise.resolve().then(item.action).catch((error) => notify(String(error), "error"));
    });
    menu.append(node);
  }
  menu.classList.add("open");
  const x = event.clientX || event.target.getBoundingClientRect().left;
  const y = event.clientY || event.target.getBoundingClientRect().bottom;
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + "px";
  menu.querySelector("button").focus({ preventScroll: true });
}

function closeMenu(restoreFocus = false) {
  $("ctx-menu").classList.remove("open");
  if (restoreFocus) menuTrigger?.focus({ preventScroll: true });
  menuTrigger = null;
}

let modalTrigger;
let modalCleanup;

function openModal({ title, sub, body, footer, size, brand = false, dismissible = true, onCleanup = null }) {
  const prevCleanup = modalCleanup;
  modalCleanup = onCleanup || undefined;
  prevCleanup?.();
  const modal = $("modal");
  const backdrop = $("modal-backdrop");
  if (!backdrop.classList.contains("open")) modalTrigger = document.activeElement;
  closeMenu();
  closeNotifications();
  modal.className = "modal" + (size ? " " + size : "");
  modal.setAttribute("aria-labelledby", "modal-title");
  modal.replaceChildren(
    h("div", "modal-header",
      h("div", "modal-heading",
        brand ? h("img", { class: "modal-logo", src: "logo.png", alt: "" }) : null,
        h("div", null, h("h3", { id: "modal-title" }, title), sub ? h("p", null, sub) : null)),
      h("button", { class: "modal-close", type: "button", "aria-label": "关闭", hidden: !dismissible, onclick: closeModal }, icon("x", 16))),
    h("div", "modal-body", body));
  if (footer) modal.append(h("div", "modal-footer", footer));
  backdrop.classList.add("open");
  modal.focus();
}

let cancelConfirmation;
function closeModal() {
  const cleanup = modalCleanup;
  modalCleanup = undefined;
  cleanup?.();
  $("modal-backdrop").classList.remove("open");
  modalTrigger?.focus({ preventScroll: true });
  modalTrigger = null;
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

function formatOverlayShortcut(raw) {
  const s = String(raw || prefs?.options?.overlayShortcut || "Alt+`");
  return s.replace(/\+`$/, "+~").replace(/\+/g, " ");
}

function openHelp() {
  const rows = [
    ["游戏中呼出/收起置顶悬浮窗", formatOverlayShortcut()],
    ["聚焦搜索", "Ctrl K"], ["快捷指令面板", "Ctrl P"], ["折叠侧边栏", "Ctrl B"], ["切换明暗主题", "Ctrl Shift L"],
    ["切换到第 1-5 页（主键盘）", "Ctrl 1~5"], ["刷新目录", "F5"], ["快捷键帮助", "F1"], ["关闭抽屉/弹窗", "Esc"], ["卡片更多操作", "右键"]
  ];
  openModal({
    title: "快捷键与帮助",
    sub: "Trainer 适配器是 FLiNG 修改器的第三方客户端，仅限单机/离线游戏使用。",
    body: h("div", "kbd-list", rows.map(([name, keys]) =>
      h("div", "shortcut-row", h("span", null, name), h("span", null, keys.split(" ").map((key) => h("span", { class: "kbd", style: "margin-left:4px" }, key)))))),
    footer: [button("访问 FLiNG 官网", () => invoke("open_home"), "ghost", "folder"), button("知道了", closeModal, "primary")]
  });
}

function openAbout() {
  openModal({
    title: "关于 Trainer 管理器",
    sub: prefs?.version ? "v" + prefs.version : null,
    size: "modal-update",
    brand: true,
    body: h("p", "about-description", "FLiNG Trainer 的第三方客户端，仅限单机或离线游戏使用。修改器版权归原作者所有。"),
    footer: [
      button("FLiNG 官网", () => invoke("open_home"), "secondary", "folder"),
      button("反馈问题", openDiagnostics, "secondary"),
      button("检查应用更新", () => checkForAppUpdate(true), "primary", "refresh")
    ]
  });
}

function openDiagnostics() {
  const current = selection;
  const session = current?.panel?.session;
  const lines = ["TrainerDock " + (prefs?.version ? "v" + prefs.version : "版本未知")];
  if (current) {
    const trainer = current.trainer;
    const file = detailFile(current);
    lines.push("游戏：" + labelFor(trainer));
    if (trainer.gameVersion) lines.push("支持的游戏版本：" + trainer.gameVersion);
    if (file) lines.push("修改器：" + file.name);
    lines.push("连接状态：" + (!session ? "修改器未启动" : !session.ready ? "正在等待修改器窗口" : gameConnectionLabel(session)));
  }
  const preview = h("textarea", {
    class: "text-input diagnostic-preview", readonly: true, rows: lines.length + 1, "aria-label": "诊断信息预览"
  });
  preview.value = lines.join("\n");
  const status = h("p", { class: "diagnostic-status muted", role: "status" });
  openModal({
    title: "反馈问题",
    body: [preview, status],
    footer: [
      button("打开 GitHub 反馈页", () => invoke("open_feedback_page"), "secondary", "external"),
      button("复制最近一次操作", async () => {
        const text = recentActionText();
        if (!text) { status.textContent = "暂无面板操作记录。"; return; }
        await navigator.clipboard.writeText(text);
        status.textContent = "已复制最近一次操作。";
      }, "secondary", "copy"),
      button("复制诊断信息", async () => {
        await navigator.clipboard.writeText(preview.value);
        status.textContent = "已复制诊断信息。";
      }, "primary", "copy")
    ]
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

function syncSearchPlaceholder() {
  const input = $("global-search");
  if (!input) return;
  input.placeholder = view === "library"
    ? "筛选库中游戏（按 Enter 在线搜索目录）"
    : "搜索游戏名称（支持中文名与简称）";
}

function switchView(next) {
  if (!pages[next]) return;
  view = next;
  closeDetails(false);
  closeMenu();
  closeNotifications();
  syncSearchPlaceholder();
  $("main-content").scrollTop = 0;
  render();
  renderActiveSessionBar();
  if (next === "library" && !scanAttempted) void scanGames();
  if (next === "security") void refreshSecurity();
}

function render() {
  for (const tab of document.querySelectorAll(".nav-item[data-tab]")) {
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

function rememberOptionsLocal(id, options) {
  if (!Array.isArray(options) || !options.length) return;
  cachedOptionsMap.delete(id);
  cachedOptionsMap.set(id, options);
  while (cachedOptionsMap.size > 80) {
    const oldest = [...cachedOptionsMap.keys()].find((k) => !filesByGame[k] && !favorites.has(k)) ?? cachedOptionsMap.keys().next().value;
    cachedOptionsMap.delete(oldest);
  }
  try { localStorage.setItem("trainerdock.optionsCache.v1", JSON.stringify([...cachedOptionsMap])); } catch {}
}

function markRecentPlayed(id) {
  recentPlayed.delete(id);
  recentPlayed.set(id, Date.now());
  while (recentPlayed.size > 16) recentPlayed.delete(recentPlayed.keys().next().value);
  try { localStorage.setItem("trainerdock.recentPlayed.v1", JSON.stringify([...recentPlayed])); } catch {}
}

function pageHeader(title, subtitle, ...rightNodes) {
  return h("header", "workspace-hero-header",
    h("div", "workspace-hero-titles",
      h("h1", "workspace-hero-title", title),
      subtitle ? h("p", "workspace-hero-sub", subtitle) : null),
    rightNodes.length ? h("div", "workspace-hero-right", ...rightNodes) : null);
}

const fallbackGradients = [
  "linear-gradient(135deg, #1f2937 0%, #111827 100%)",
  "linear-gradient(135deg, #172554 0%, #0f172a 100%)",
  "linear-gradient(135deg, #064e3b 0%, #0f172a 100%)",
  "linear-gradient(135deg, #3b0764 0%, #18181b 100%)",
  "linear-gradient(135deg, #451a03 0%, #1c1917 100%)",
  "linear-gradient(135deg, #3f1d2e 0%, #18181b 100%)"
];

function cover(trainer, ratioClass = "") {
  const wrap = h("div", "cover-wrap " + ratioClass);
  const src = trainer.cover;
  if (src && resolvedCovers.has(src)) {
    const image = el("img", "trainer-cover");
    image.alt = "";
    image.decoding = "async";
    image.src = resolvedCovers.get(src);
    wrap.append(image);
    return wrap;
  }
  const grad = fallbackGradients[Math.abs(Number(trainer.id) || 0) % fallbackGradients.length];
  const label = labelFor(trainer);
  const art = h("div", { class: "cover-fallback", style: "background:" + grad },
    h("span", "cover-fallback-mark", label.slice(0, 2)),
    h("span", { class: "cover-fallback-wm", "aria-hidden": "true" }, (trainer.title || label).slice(0, 3).toUpperCase()));
  wrap.append(art);
  if (src) {
    if (!coverCache.has(src)) coverCache.set(src, invoke("cover_image", { url: src }).catch(() => null));
    void coverCache.get(src).then((data) => {
      if (!data) return;
      resolvedCovers.set(src, data);
      if (wrap.isConnected) {
        const image = el("img", "trainer-cover");
        image.alt = "";
        image.loading = "lazy";
        image.decoding = "async";
        image.src = data;
        art.replaceWith(image);
      }
      if (selection?.trainer.cover === src) {
        const drawer = $("detail-drawer");
        if (drawer && !drawer.querySelector(".drawer-ambient-glow")) {
          drawer.prepend(h("div", { class: "drawer-ambient-glow", "aria-hidden": "true" }, h("img", { src: data, alt: "" })));
        }
      }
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
  if (trainerStops.get(id)?.pending) return ["正在停止", "tag-amber"];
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
    { label: favorites.has(trainer.id) ? "取消收藏" : "加入收藏", action: () => toggleFavorite(trainer) },
    "-"
  ];
  if (files.length) {
    const file = preferredFile(trainer.id);
    const latest = updates.get(trainer.id);
    if (trainerStops.get(trainer.id)?.pending) items.push({ label: "正在停止…", disabled: true });
    else if (isRunning(file)) items.push({ label: trainerStops.get(trainer.id)?.error ? "重试停止" : "停止修改器", action: () => stopFile(trainer, file) });
    else if (/\.exe$/i.test(file.name)) {
      if (prefs?.gameExecutables?.[trainer.id]) {
        items.push({ label: "启动游戏与修改器", action: () => launchTogether(trainer, file) });
      }
      items.push({ label: "启动修改器", action: () => launchFile(trainer, file) });
    }
    else items.push({ label: "解压修改器", action: () => extractFile(trainer, file) });
    if (latest) items.push({ label: "更新到最新版", action: () => enqueueDownload(trainer, latest.key) });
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
  if (file && (trainerStops.get(trainer.id)?.pending || isRunning(file))) return launchButton(trainer, file);
  const task = transfers.get(trainer.id);
  if (task && (task.status === "active" || task.status === "queued")) {
    const done = task.total ? Math.min(100, Math.round((task.bytes / task.total) * 100)) + "%" : task.status === "queued" ? "排队" : "…";
    const node = button(done, () => switchView("downloads"), "secondary");
    return node;
  }
  if (!files.length) return button("下载", () => enqueueDownload(trainer), "primary", "download");
  const latest = updates.get(trainer.id);
  const primary = launchButton(trainer, file);
  if (latest) {
    return h("span", { style: "display:inline-flex;gap:6px;align-items:center" },
      button("更新", () => enqueueDownload(trainer, latest.key), "secondary", "up"),
      primary);
  }
  return primary;
}

/* ----------------------------------------------------------------- catalog */

async function loadCatalog(page = 1) {
  const sequence = ++searchSequence;
  catalog = { trainers: [], page, hasNext: false, loading: true };
  $("status-dot").classList.remove("offline");
  render();
  try {
    const terms = searchTerms(catalogQuery);
    const results = await Promise.allSettled(terms.map((query) => invoke("search", { query, page })));
    if (sequence !== searchSequence) return;
    const found = results.filter((result) => result.status === "fulfilled").map((result) => result.value);
    if (!found.length) throw results[0].reason;
    const trainers = new Map();
    for (const result of found) for (const trainer of result.trainers) trainers.set(trainer.id, trainer);
    catalog = { trainers: [...trainers.values()], hasNext: found.some((result) => result.hasNext), page, loading: false };
    for (const trainer of catalog.trainers) metadata.set(trainer.id, trainer);
  } catch (error) {
    if (sequence !== searchSequence) return;
    catalog = { ...catalog, loading: false, error: String(error) };
    $("status-dot").classList.add("offline");
  }
  if (view === "catalog") render();
}

function refreshCatalog() {
  switchView("catalog");
  return loadCatalog();
}

function trainerCard(trainer) {
  const [statusLabel, statusClass] = statusOf(trainer.id);
  const running = trainerRunning(trainer.id);
  const fav = favorites.has(trainer.id);
  const star = h("button", { class: "star-btn" + (fav ? " starred" : ""), "aria-label": fav ? "取消收藏" : "收藏", title: fav ? "取消收藏" : "收藏" }, fav ? "★" : "☆");
  star.addEventListener("click", (event) => {
    event.stopPropagation();
    void toggleFavorite(trainer);
  });
  const tags = h("div", "badges-row");
  if (statusLabel !== "待下载") tags.append(h("span", "tag " + statusClass, statusLabel));
  const art = cover(trainer);
  art.append(h("div", "cover-overlay", tags, star));
  const name = h("button", { class: "game-name", type: "button", "data-catalog-game": trainer.id, "data-library-game": trainer.id }, labelFor(trainer));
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
        button("详情", () => openDetails(trainer, name), "ghost"), quickAction(trainer)))));
  card.addEventListener("click", () => openDetails(trainer, name));
  card.addEventListener("contextmenu", (event) => openTrainerMenu(event, trainer));
  return card;
}

function trainerRow(trainer) {
  const [statusLabel, statusClass] = statusOf(trainer.id);
  const label = labelFor(trainer);
  const name = h("button", { class: "game-name", type: "button", "data-catalog-game": trainer.id }, label);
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
  row.addEventListener("click", () => openDetails(trainer, name));
  row.addEventListener("contextmenu", (event) => openTrainerMenu(event, trainer));
  return row;
}

function renderCatalogSpotlight(featured) {
  if (!featured) return null;
  const [statusLabel, statusClass] = statusOf(featured.id);
  const titleZh = labelFor(featured);
  const art = cover(featured, "spotlight-cover");
  const glowSrc = featured.cover ? resolvedCovers.get(featured.cover) : null;
  return h("article", { class: "catalog-spotlight", onclick: () => openDetails(featured) },
    glowSrc ? h("img", { class: "catalog-spotlight-glow", src: glowSrc, alt: "", "aria-hidden": "true" }) : null,
    art,
    h("div", "catalog-spotlight-body",
      h("div", "badges-row",
        h("span", "tag tag-blue", "近期焦点更新"),
        statusLabel !== "待下载" ? h("span", "tag " + statusClass, statusLabel) : null,
        (featured.platforms || []).slice(0, 3).map((p) => h("span", "tag tag-neutral", p))),
      h("div", "catalog-spotlight-titles",
        h("h2", null, titleZh),
        titleZh !== featured.title ? h("p", null, featured.title) : null),
      h("div", "meta-row",
        featured.gameVersion ? h("span", null, "适用版本 " + featured.gameVersion) : null,
        featured.updated ? [h("span", "dot"), h("span", null, "更新于 " + featured.updated)] : null,
        featured.options ? [h("span", "dot"), h("span", null, "共 " + featured.options + " 项修改功能")] : null),
      h("div", { class: "row-actions", style: "margin-top:4px", onclick: (e) => e.stopPropagation() },
        quickAction(featured),
        button("查看功能与详情", () => openDetails(featured), "secondary"))));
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
  const platSelect = selectControl(catalogPlatform, [
    ["all", "全部平台"],
    ["Steam", "Steam"],
    ["Xbox", "Xbox / Game Pass"],
    ["Epic", "Epic"]
  ], (val) => {
    catalogPlatform = val;
    render();
  }, "筛选平台");
  section.append(
    pageHeader(
      catalogQuery ? "搜索「" + catalogQuery + "」" : "发现修改器",
      catalogQuery ? "来自 FLiNG 官方目录的匹配结果" : "同步 FLiNG 最新发布与更新的单机修改器目录",
      button("快捷指令", openCommandPalette, "ghost", "zap")),
    h("div", "catalog-toolbar", tabs, platSelect, seg));
  if (!catalog.loading && !catalog.error && catalogFilter === "all" && !catalogQuery && catalog.page === 1 && catalogPlatform === "all" && viewMode === "cards" && catalog.trainers.length > 4) {
    const spotlight = renderCatalogSpotlight(catalog.trainers[0]);
    if (spotlight) section.append(spotlight);
  }
  if (!hideInstalledRecommend && catalogFilter === "all" && !catalogQuery && catalog.page === 1) {
    const recIds = [...matches.keys()].filter((id) => !filesByGame[id] && metadata.get(id) && !metadata.get(id).unresolved).slice(0, 4);
    if (recIds.length) {
      section.append(h("div", "installed-recommend",
        h("div", "installed-recommend-head",
          h("strong", null, "本机已安装 · 可直接下载 (" + recIds.length + ")"),
          button("收起", () => { hideInstalledRecommend = true; render(); }, "ghost")),
        h("div", "installed-strip", recIds.map((id) => {
          const trainer = metadata.get(id);
          const game = matches.get(id);
          return h("div", "installed-chip",
            h("div", "installed-chip-info",
              h("button", { class: "game-name installed-chip-title", type: "button", onclick: () => openDetails(trainer) }, labelFor(trainer)),
              h("span", { class: "muted", style: "font-size:11px" }, game?.platform || "")),
            quickAction(trainer));
        }))));
    }
  }
  if (catalogFilter === "all" && catalog.loading) {
    section.append(h("div", "cards-grid", Array.from({ length: 6 }, () => h("div", "skeleton"))));
    return section;
  }
  if (catalogFilter === "all" && catalog.error) {
    section.append(empty(catalog.error, button("重试", () => loadCatalog(catalog.page), "primary", "refresh")));
    return section;
  }
  const filterInput = catalogFilter === "all" ? "" : $("global-search").value.trim();
  const trainers = (catalogFilter === "favorites"
    ? [...favorites].map((id) => metadata.get(id)).filter(Boolean)
    : catalogFilter === "owned"
      ? Object.keys(filesByGame).map((id) => metadata.get(Number(id))).filter((trainer) => trainer && !trainer.unresolved)
      : catalog.trainers).filter((trainer) => {
    if (!matchesLocalFilter(trainer, filterInput)) return false;
    if (catalogPlatform === "all") return true;
    return (trainer.platforms || []).some((p) => p.toLowerCase().includes(catalogPlatform.toLowerCase()));
  });
  if (!trainers.length) {
    if (catalogFilter === "all" && catalogQuery) {
      const message = /\p{Script=Han}/u.test(catalogQuery)
        ? "未找到相关修改器，可以试试用英文游戏名搜索。"
        : "未找到相关修改器，可以试试输入完整游戏名或换个关键词。";
      section.append(h("p", { class: "catalog-no-results muted", role: "status" }, message));
    } else {
      section.append(empty(catalogFilter === "favorites" ? "还没有收藏的修改器" : catalogFilter === "owned" ? "还没有下载过修改器" : "没有找到修改器"));
    }
    return section;
  }
  if (viewMode === "list") {
    const table = h("table", "data-table catalog-table",
      h("colgroup", null, ["game", "version", "status", "actions"].map((column) => h("col", "catalog-col-" + column))),
      h("thead", null, h("tr", null, ["游戏", "版本 / 更新", "状态", "操作"].map((label) => h("th", { scope: "col" }, label)))),
      h("tbody", null, trainers.map(trainerRow)));
    section.append(h("div", "panel-box table-scroll", table));
  } else {
    const gridList = (catalogFilter === "all" && !catalogQuery && catalog.page === 1 && catalogPlatform === "all" && trainers.length > 4)
      ? trainers.slice(1)
      : trainers;
    section.append(h("div", "cards-grid", gridList.map(trainerCard)));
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

function submitSearch() {
  catalogQuery = $("global-search").value.trim();
  catalogFilter = "all";
  return refreshCatalog();
}

function clearSearch() {
  const input = $("global-search");
  input.value = "";
  $("search-wrap").classList.remove("has-value");
  input.focus();
  if (view === "library" || (view === "catalog" && catalogFilter !== "all")) {
    render();
    return;
  }
  return submitSearch();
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

async function refreshActiveSession() {
  const request = ++activeRead;
  try {
    const active = await invoke("active_panel_session");
    if (request !== activeRead) return;
    if (activePanelSession && activePanelSession.id !== active?.id) clearGameLaunch(activePanelSession.id);
    if (active && active.gameConnection !== "waitingForGame") clearGameLaunch(active.id);
    activePanelSession = active;
  } catch {
    return;
  }
  renderActiveSessionBar();
}

function renderSidebarLivePod() {
  const pod = $("sidebar-live-pod");
  if (!pod) return;
  const active = activePanelSession;
  if (!active) {
    pod.hidden = true;
    pod.replaceChildren();
    return;
  }
  const trainer = metadata.get(active.id) || { id: active.id, title: "修改器 #" + active.id };
  const connText = !active.ready ? "正在启动…" : gameConnectionLabel(active);
  const connected = active.gameConnection === "connected";
  const btn = h("button", {
    class: "sidebar-live-btn" + (connected ? " is-connected" : ""),
    type: "button",
    title: labelFor(trainer) + " · " + connText + "（点击打开控制面板）",
    onclick: () => openDetails(trainer, null, "panel")
  },
    h("span", "sidebar-live-dot"),
    h("span", "sidebar-live-body",
      h("strong", null, labelFor(trainer)),
      h("small", null, connText)));
  pod.replaceChildren(btn);
  pod.hidden = false;
}

function openOverlaySetting() {
  switchView("settings");
  const input = document.querySelector('input[aria-label="启用游戏内悬浮窗"]');
  input?.scrollIntoView({ block: "center" });
  input?.focus({ preventScroll: true });
}

async function openOverlay() {
  if (prefs?.options?.overlayEnabled === false) {
    openOverlaySetting();
    return;
  }
  await invoke("show_overlay", { collapsed: !overlayShown, focus: overlayShown });
}

function syncOverlayEntry(node) {
  const enabled = prefs?.options?.overlayEnabled !== false;
  const shown = enabled && overlayShown;
  const label = !enabled ? "悬浮窗已关闭" : shown ? "悬浮窗已开启" : "显示悬浮球";
  const text = node.querySelector(".overlay-entry-label");
  if (text) text.textContent = label;
  node.classList.toggle("overlay-visible", shown);
  node.title = !enabled ? "前往设置开启悬浮窗" : shown ? "展开悬浮控制面板" : "显示悬浮球";
  node.setAttribute("aria-label", label + "，" + node.title);
}

function syncOverlayEntries() {
  for (const node of document.querySelectorAll(".overlay-entry, #btn-overlay")) syncOverlayEntry(node);
}

function overlayEntry() {
  const node = button(h("span", "overlay-entry-label"), openOverlay, "secondary", "pip");
  node.classList.add("overlay-entry");
  syncOverlayEntry(node);
  return node;
}

function renderActiveSessionBar() {
  renderSidebarLivePod();
  const bar = $("active-session-bar");
  if (!bar) return;
  const active = activePanelSession;
  if (!active || selection?.trainer.id === active.id) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  const trainer = metadata.get(active.id) || { id: active.id, title: "修改器 #" + active.id };
  const connText = !active.ready ? "正在启动…" : gameConnectionLabel(active);
  const connClass = active.gameConnection === "connected" ? "tag-green" : "tag-amber";
  const exeName = prefs?.gameExecutables?.[active.id];
  const actions = h("div", "row-actions");
  if (active.gameConnection === "waitingForGame" && (exeName || gameLaunchAttempts.has(active.id)) && !trainerStops.get(active.id)?.pending) {
    actions.append(gameLaunchActions(active.id));
  }
  actions.append(
    overlayEntry(),
    button("打开控制面板", () => openDetails(trainer, null, "panel"), "secondary"),
    button(active.background ? "显示原窗口" : "转入后台", async () => {
      await invoke("set_trainer_panel_background", { id: active.id, background: !active.background });
      await refreshActiveSession();
    }, "ghost"),
    stopButton(trainer, active));
  bar.replaceChildren(
    h("div", "active-session-info",
      h("span", "active-session-dot"),
      h("span", "active-session-title", labelFor(trainer)),
      h("span", "tag " + connClass, connText)),
    actions);
  bar.hidden = false;
}

async function pollRunning(force = false) {
  if (document.hidden && !force) return;
  const request = ++runningRead;
  await refreshActiveSession();
  if (request !== runningRead) return;
  if (!Object.keys(filesByGame).length) return;
  try {
    const next = new Set(await invoke("running_processes"));
    if (request !== runningRead) return;
    const names = Object.values(filesByGame).flat().map((file) => file.name.toLowerCase());
    const now = new Set(names.filter((name) => next.has(name)));
    const changed = now.size !== running.size || [...now].some((name) => !running.has(name));
    running = now;
    let clearedStop = false;
    for (const [id, stop] of trainerStops) {
      if (!stop.pending && stop.name && !now.has(stop.name) && activePanelSession?.id !== id) {
        trainerStops.delete(id);
        clearedStop = true;
      }
    }
    if (changed || clearedStop) {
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

async function launchFile(trainer, file, panelMode) {
  if (startingTogether.has(trainer.id) || trainerStops.get(trainer.id)?.pending) return;
  clearGameLaunch(trainer.id);
  if (panelMode === undefined) {
    const panel = await invoke("trainer_panel", { id: trainer.id });
    if (!panel) throw Error("后台启动仅适用于 Windows。");
    void openDetails(trainer, null, "panel", file, panel);
    if (panel.session || (needsAdmin(panel, file) && !panel.hostElevated)) return;
    panelMode = true;
  }
  const result = await invoke("launch_trainer", { ...fileArgs(trainer.id, file), panelMode });
  markRecentPlayed(trainer.id);
  notify("已启动 " + labelFor(trainer) + (result.elevated ? "（管理员）" : ""), "success");
  if (panelMode && selection?.trainer.id === trainer.id) await refreshTrainerPanel(selection);
  setTimeout(pollRunning, 1500);
}

async function launchTogether(trainer, file) {
  const id = trainer.id;
  if (startingTogether.has(id) || trainerStops.get(id)?.pending || gameLaunchAttempts.get(id)?.busy) return;
  startingTogether.add(id);
  try {
    const panel = await invoke("trainer_panel", { id });
    if (!panel) throw Error("后台启动仅适用于 Windows。");
    if (selection?.trainer.id === id) setDrawerTab("panel");
    else void openDetails(trainer, null, "panel", file, panel);
    if (needsAdmin(panel, file) && !panel.hostElevated) return;
    if (!panel.session || panel.session.gameConnection === "waitingForGame") {
      await invoke("backup_before_game_launch", { id });
    }
    if (!panel.session) {
      clearGameLaunch(id);
      await invoke("launch_trainer", { ...fileArgs(id, file), panelMode: true });
      markRecentPlayed(id);
    }
    if (!panel.session || panel.session.gameConnection === "waitingForGame") await launchGame(id);
    if (selection?.trainer.id === id) await refreshTrainerPanel(selection);
    setTimeout(pollRunning, 1500);
  } finally {
    startingTogether.delete(id);
  }
}

function stopButton(trainer, file, disabled = false) {
  const stop = trainerStops.get(trainer.id);
  const retry = stop?.key === file.key && stop.rootId === file.rootId && stop.error;
  const label = stop?.pending ? "正在停止…" : retry ? "重试停止" : "停止";
  const node = button(label, () => stopFile(trainer, file), "danger", "stop");
  node.disabled = disabled || Boolean(stop?.pending);
  if (retry) node.title = stop.error;
  return node;
}

function renderTrainerActions(id) {
  render();
  if (selection?.trainer.id === id) renderDetails();
  renderActiveSessionBar();
}

async function stopFile(trainer, file) {
  const id = trainer.id;
  if (trainerStops.get(id)?.pending) return;
  const local = localFiles(id).find((item) => item.key === file.key && item.rootId === file.rootId);
  const stop = { key: file.key, rootId: file.rootId, name: local?.name.toLowerCase(), pending: true };
  trainerStops.set(id, stop);
  renderTrainerActions(id);
  try {
    await invoke("stop_trainer", fileArgs(id, file));
    clearGameLaunch(id);
    notify("已停止 " + labelFor(trainer), "info");
  } catch (error) {
    stop.error = String(error);
    notify(stop.error, "error");
  } finally {
    try {
      await Promise.all([
        pollRunning(true),
        selection?.trainer.id === id ? refreshTrainerPanel(selection) : null
      ]);
    } finally {
      stop.pending = false;
      if (!stop.error || (stop.name && !running.has(stop.name) && activePanelSession?.id !== id)) trainerStops.delete(id);
      renderTrainerActions(id);
    }
  }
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
  if (trainerStops.get(trainer.id)?.pending || isRunning(file)) return stopButton(trainer, file);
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
          const queryTerm = searchTerms(game.title)[0] || game.title;
          const cacheKey = stripEdition(normalized(queryTerm));
          const cachedId = matchCache.get(cacheKey);
          const known = (cachedId && metadata.get(cachedId) && !metadata.get(cachedId).unresolved ? metadata.get(cachedId) : null)
            || [...metadata.values()].find((trainer) => !trainer.unresolved && (sameGame(trainer.title, game.title) || sameGame(trainer.title, queryTerm)));
          try {
            const result = known ? [known] : (await invoke("search", { query: queryTerm, page: 1 })).trainers;
            const match = result.find((trainer) => sameGame(trainer.title, game.title) || sameGame(trainer.title, queryTerm));
            if (!match) continue;
            metadata.set(match.id, match);
            matches.set(match.id, game);
            if (cacheKey) matchCache.set(cacheKey, match.id);
          } catch {
            failed++;
          }
        }
      }));
      saveMetadata();
      try { localStorage.setItem("trainerdock.matchCache.v1", JSON.stringify([...matchCache])); } catch {}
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

function showUpdateCheck(title) {
  const status = h("p", { class: "muted", role: "status" }, "正在检查更新…");
  openModal({ title, body: status });
  return status;
}

function showUpdateCheckResult(title, message) {
  openModal({
    title,
    body: h("p", "muted", message),
    footer: [button("知道了", closeModal, "primary")]
  });
}

async function checkUpdates(quiet = false) {
  if (checking) return checking;
  const status = quiet ? null : showUpdateCheck("检查修改器更新");
  checking = (async () => {
    await refreshLibrary();
    if (localError) return "无法读取本地修改器库，请重试。";
    const ids = Object.keys(filesByGame).map(Number);
    let failed = 0;
    let found = 0;
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(3, ids.length) }, async () => {
      while (index < ids.length) {
        const id = ids[index++];
        try {
          const data = await invoke("details", { id });
          metadata.set(id, data.trainer);
          markLatest(id, data.latestVersion);
          if (updates.has(id)) found++;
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
    if (!ids.length) return "库中没有已下载的修改器。";
    if (failed === ids.length) return "暂时无法检查修改器更新，请稍后重试。";
    const summary = found ? "发现 " + found + " 款修改器有新版，可在库中更新。" : "未发现可用的新版。";
    return failed ? summary + "另有 " + failed + " 款暂时无法检查。" : summary;
  })();
  render();
  try {
    const result = await checking;
    if (status?.isConnected && $("modal-backdrop").classList.contains("open")) {
      showUpdateCheckResult("修改器更新检查结果", result);
    }
  } finally {
    checking = null;
    render();
  }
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

function renderRecentStage() {
  const recentIds = [...recentPlayed.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id)
    .filter((id) => filesByGame[id] && metadata.get(id))
    .slice(0, 3);
  if (!recentIds.length) return null;
  const cards = recentIds.map((id) => {
    const trainer = metadata.get(id);
    const file = preferredFile(id);
    const runningNow = trainerRunning(id);
    const lastTs = recentPlayed.get(id);
    const exeName = prefs?.gameExecutables?.[id];
    const autoPreset = trainerPresets.get(id)?.auto;
    const thumb = cover(trainer, "recent-thumb");
    const glowSrc = trainer.cover ? resolvedCovers.get(trainer.cover) : null;
    const primaryBtn = trainerStops.get(id)?.pending && file ? stopButton(trainer, file) : runningNow
      ? button("进入面板", () => openDetails(trainer, null, "panel"), "primary", "game")
      : file && /\.exe$/i.test(file.name) && exeName
        ? button("双启开玩", () => launchTogether(trainer, file), "primary", "play")
        : quickAction(trainer);
    return h("div", { class: "recent-stage-card" + (runningNow ? " is-running" : ""), onclick: () => openDetails(trainer, null, runningNow ? "panel" : "options") },
      glowSrc ? h("img", { class: "recent-stage-glow", src: glowSrc, alt: "", "aria-hidden": "true" }) : null,
      thumb,
      h("div", "recent-stage-info",
        h("div", "recent-stage-title", labelFor(trainer)),
        h("div", "recent-stage-meta",
          runningNow ? h("span", "tag tag-green", "运行中") : h("span", null, "上次启动 · " + ago(lastTs)),
          autoPreset ? h("span", "tag tag-neutral", "自动预设：" + autoPreset) : null)),
      h("div", { class: "recent-stage-actions", onclick: (e) => e.stopPropagation() }, primaryBtn));
  });
  return h("div", "recent-stage",
    h("div", "recent-stage-head",
      h("strong", null, "最近使用 · 快速继续"),
      h("span", "muted", "点击卡片查看详情，支持游戏与修改器一键联动启动")),
    h("div", "recent-stage-grid", cards));
}

function renderLibrary() {
  const section = h("section", { class: "catalog-view", "aria-label": "库" });
  const scan = button(scanning ? "扫描中…" : "扫描本机游戏", () => scanGames(true), "primary", "search");
  scan.disabled = Boolean(scanning);
  const owned = Object.keys(filesByGame).length;
  const ids = [...new Set([...Object.keys(filesByGame).map(Number), ...matches.keys(), ...missing.map((entry) => entry.id)])];
  const waiting = ids.length - owned;
  const check = button(checking ? "检查中…" : "检查更新", () => checkUpdates(), "secondary", "refresh");
  check.disabled = Boolean(checking) || !owned;
  const seg = h("div", { class: "seg", role: "group", "aria-label": "库视图" });
  for (const [mode, label, ico] of [["cards", "卡片", "grid"], ["list", "列表", "list"]]) {
    const node = h("button", { class: mode === libraryViewMode ? "active" : "", type: "button", "aria-pressed": String(mode === libraryViewMode) }, icon(ico, 13), label);
    node.addEventListener("click", () => {
      libraryViewMode = mode;
      try { localStorage.setItem("trainerdock.libraryViewMode", mode); } catch {}
      render();
    });
    seg.append(node);
  }
  const tabs = filters([["all", "全部"], ["owned", "已下载", owned || null], ["missing", "待下载", waiting || null]], libraryFilter, (key) => {
    libraryFilter = key;
    render();
  });
  const kpiChips = h("div", "kpi-pill-row",
    h("span", "kpi-pill", "已下载 ", h("b", null, String(owned))),
    updates.size ? h("span", "kpi-pill warn", "待更新 ", h("b", null, String(updates.size))) : null,
    matches.size ? h("span", "kpi-pill", "本机匹配 ", h("b", null, String(matches.size))) : null);
  section.append(
    pageHeader("我的修改器库", "管理本机已下载版本、扫描 Steam / Xbox / Epic 游戏并一键启动", kpiChips),
    h("div", "workspace-toolbar", tabs, h("div", "row-actions",
      seg, button("打开下载目录", () => invoke("open_downloads"), "ghost", "folder"), check, scan)));
  if (localError) section.append(empty(localError, button("重试", async () => { await refreshLibrary(); render(); }, "primary")));
  const filterInput = $("global-search").value.trim();
  if (libraryFilter === "all" && !filterInput) {
    const recentStage = renderRecentStage();
    if (recentStage) section.append(recentStage);
  }
  const visible = ids.filter((id) => {
    if (libraryFilter !== "all" && Boolean(filesByGame[id]) !== (libraryFilter === "owned")) return false;
    const trainer = metadata.get(id);
    if (!trainer) return false;
    const game = matches.get(id);
    return matchesLocalFilter(trainer, filterInput, (game?.title || "") + " " + (game?.platform || ""));
  });
  if (!visible.length) {
    const message = filterInput ? "库中没有匹配「" + filterInput + "」的游戏"
      : scanning ? "正在匹配本机游戏…"
        : libraryFilter === "owned" ? "还没有已下载的修改器"
          : libraryFilter === "missing" ? "没有匹配到待下载的修改器"
            : "扫描本机游戏，或在发现页下载修改器";
    section.append(empty(message, filterInput ? button("去发现页搜索", submitSearch, "primary", "search") : null));
    return section;
  }
  if (libraryViewMode === "cards") {
    section.append(h("div", "cards-grid", visible.map((id) => metadata.get(id)).filter(Boolean).map(trainerCard)));
  } else {
    const rows = visible.map(libraryRow).filter(Boolean);
    section.append(h("div", "panel-box table-scroll", h("table", "data-table library-table",
      h("thead", null, h("tr", null, ["游戏", "本机版本 / 文件", "状态", "操作"].map((label) => h("th", null, label)))),
      h("tbody", null, rows))));
  }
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

function updateDownloadDom(task) {
  const row = document.querySelector(`.dl-item[data-dl-id="${task.trainer.id}"]`);
  if (!row) return false;
  const percent = task.total ? Math.min(100, Math.round((task.bytes / task.total) * 100)) : null;
  const bar = row.querySelector('[data-role="bar"]');
  if (bar) bar.style.width = (percent ?? 8) + "%";
  const stateEl = row.querySelector('[data-role="state"]');
  if (stateEl) stateEl.textContent = percent != null ? percent + "%" : task.bytes ? fmtBytes(task.bytes) : "正在连接…";
  const metaEl = row.querySelector('[data-role="meta"]');
  const eta = task.total && task.speed > 0 ? "剩余约 " + Math.max(1, Math.round((task.total - task.bytes) / task.speed)) + " 秒" : "";
  if (metaEl) metaEl.textContent = [task.speed ? fmtBytes(task.speed) + "/s" : "", eta].filter(Boolean).join(" · ");
  const speedEl = document.querySelector('[data-role="live-speed"]');
  if (speedEl) {
    const speed = [...transfers.values()].filter((t) => t.status === "active").reduce((sum, t) => sum + t.speed, 0);
    speedEl.textContent = speed > 0 ? fmtBytes(speed) + "/s" : "";
  }
  return true;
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
    if (now - lastTime >= 500) {
      task.speed = ((bytes - lastBytes) / (now - lastTime)) * 1000;
      lastBytes = bytes;
      lastTime = now;
    }
    updateChrome();
    if (view === "downloads") updateDownloadDom(task);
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
    ? h("div", "progress-track", h("div", { class: "progress-fill" + (task.status === "active" ? " animated" : ""), "data-role": "bar", style: "width:" + (percent ?? (task.status === "queued" ? 0 : 8)) + "%" }))
    : null;
  const actions = h("div", "row-actions");
  if (task.status === "active" || task.status === "queued") actions.append(button("取消", () => cancelTask(task), "danger", "x"));
  if (task.status === "failed" || task.status === "cancelled") actions.append(button("重试", () => { transfers.delete(trainer.id); enqueueDownload(trainer, task.key); }, "primary", "refresh"));
  if (task.status === "done") {
    const file = preferredFile(trainer.id);
    if (file) actions.append(launchButton(trainer, file));
    actions.append(button("详情", () => openDetails(trainer), "ghost"));
  }
  const thumb = cover(trainer, "dl-thumb");
  return h("div", { class: "dl-item", "data-dl-id": String(trainer.id) }, thumb,
    h("div", "dl-main",
      h("div", "dl-title", labelFor(trainer), h("span", { class: "tag " + ({ done: "tag-green", failed: "tag-red", active: "tag-blue", queued: "tag-neutral", cancelled: "tag-neutral" }[task.status]) }, { queued: "排队", active: "下载中", done: "完成", failed: "失败", cancelled: "已取消" }[task.status])),
      bar,
      h("div", "dl-sub", h("span", { "data-role": "state" }, state), h("span", { "data-role": "meta" }, task.status === "active" ? [task.speed ? fmtBytes(task.speed) + "/s" : "", eta].filter(Boolean).join(" · ") : task.total ? fmtBytes(task.total) : ""))),
    actions);
}

function renderDownloads() {
  const section = h("section", { class: "downloads-page", "aria-label": "下载" });
  const tasks = [...transfers.values()].reverse();
  const live = tasks.filter((task) => task.status === "active" || task.status === "queued");
  const finished = tasks.filter((task) => !live.includes(task));
  section.append(pageHeader(
    "传输队列",
    "查看实时下载进度与历史已保存的安装包",
    h("div", "row-actions",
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
    h("span", { class: "muted", "data-role": "live-speed" }, speed > 0 ? fmtBytes(speed) + "/s" : "")), live.map(downloadItem)));
  if (finished.length) section.append(h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", "已结束 (" + finished.length + ")")), finished.map(downloadItem)));
  return section;
}

/* ---------------------------------------------------------------- security */

async function refreshDefender() {
  const directory = prefs?.downloadDirectory || "";
  let status;
  try {
    status = await invoke("defender_status");
  } catch {
    status = { available: false, excluded: null, realtime: null, directory, command: "" };
  }
  if (directory !== (prefs?.downloadDirectory || "") || (directory && status.directory !== directory)) return;
  defender = status;
  if (defender.available && defender.excluded === false) {
    addNotice("defender", "warn", "下载目录尚未加入 Defender 排除项", "修改器可能被误删，点击查看处理方法", () => switchView("security"));
  } else {
    dropNotice("defender");
  }
  updateChrome();
}

async function refreshSecurity() {
  await Promise.all([refreshDefender(), refreshLibrary()]);
  if (view === "security") render();
}

function renderSecurity() {
  const section = h("section", { "aria-label": pages.security[0] });
  section.append(pageHeader("安全与防误报中心", "配置 Windows Defender 排除目录、校验文件 SHA-256 并找回被误删的修改器"));
  const dir = prefs?.downloadDirectory || defender?.directory || "";
  const d = defender?.directory === dir ? defender : null;
  const excluded = d?.excluded;
  const protection = !d ? "检测中" : !d.available ? "未检测到" : d.realtime ? "已开启" : d.realtime === false ? "已关闭" : "状态未知";
  const exclusion = !d ? "检测中" : !d.available ? "不可用" : excluded === true ? "已添加" : excluded === false ? "未添加" : "需授权检测";
  const status = (label, value, color) => h("div", "defender-status-item",
    h("span", "muted", label), h("span", "tag tag-" + color, value));
  const command = d?.command || (dir ? `Add-MpPreference -ExclusionPath '${dir.replace(/'/g, "''")}'` : "");
  const exclude = button("添加下载目录排除项", async () => {
    const status = await invoke("defender_exclude");
    if (status.directory !== (prefs?.downloadDirectory || dir)) return;
    defender = status;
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
    statCard("alert", missing.length ? "red" : "green", "疑似被隔离", missing.length)));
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
  const step = (n, text) => h("div", "step-item", h("span", "step-num", n), h("div", null, text));
  section.append(h("div", "two-col",
    h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", "被误删后如何恢复")), h("div", "step-list",
      step("1", "打开 Windows 安全中心 → 病毒和威胁防护 → 保护历史记录。"),
      step("2", "找到被隔离的修改器，选择「操作」→「还原」或「在设备上允许」。"),
      step("3", "先把下载目录加入排除项，再回到这里点击「重新下载」。"))),
    h("div", "panel-box", h("div", "panel-header", h("h3", "panel-title", "修改器没反应怎么办")), h("div", "step-list",
      step("!", "确认 TrainerDock 已获得管理员授权，并检查键盘 NumLock 是否开启。"),
      step("!", "游戏更新后修改器可能失效，请到「库」检查更新。"),
      step("!", "带 EAC / BattlEye 的联机游戏请勿使用修改器，可能导致封号。")))));
  return section;
}

/* ---------------------------------------------------------------- settings */

async function loadSettings() {
  prefs = await invoke("get_settings");
  void applyTheme(document.body.classList.contains("theme-light"));
  syncOverlayEntries();
  updateChrome();
  if (view === "settings") render();
}

async function saveOptions(patch) {
  prefs = await invoke("save_options", { options: { ...prefs.options, ...patch } });
  syncOverlayEntries();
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

const accentOptions = [
  ["titanium", "钛白", "#ededed"],
  ["emerald", "翡翠", "#10b981"],
  ["cyber", "电光蓝", "#38bdf8"],
  ["amber", "琥珀金", "#f59e0b"]
];

let currentAccent = "titanium";
try {
  const savedAccent = localStorage.getItem("trainerdock.accent");
  if (accentOptions.some(([k]) => k === savedAccent)) currentAccent = savedAccent;
} catch {}

function applyAccent(accent) {
  currentAccent = accentOptions.some(([k]) => k === accent) ? accent : "titanium";
  document.body.dataset.accent = currentAccent;
  try { localStorage.setItem("trainerdock.accent", currentAccent); } catch {}
  syncChannel?.postMessage({ type: "accent-changed" });
}

function openOverlayShortcutModal() {
  const currentShortcut = prefs?.options?.overlayShortcut || "Alt+`";
  let captured = currentShortcut;
  const pretty = (s) => String(s || "").replace(/\+`$/, "+~");
  const box = h("div", { class: "hotkey-capture-box", tabindex: "0", role: "button", "aria-label": "按下悬浮窗呼出快捷键" },
    "⚡ " + pretty(captured));
  const statusEl = h("p", { class: "muted", style: "margin:0 0 6px;font-size:12px" },
    "直接按下想要用于呼出/隐藏悬浮窗的快捷键（如 Alt+~、F10 或 Ctrl+Shift+O）。");
  const hint = h("p", { class: "muted", style: "margin:0;font-size:11.5px" },
    "提示：全屏游戏建议开启「无边框窗口化」模式，呼出悬浮窗可直接点击开关，再次按下热键即自动隐藏并把焦点归还给游戏。");
  const onKeyDown = (event) => {
    if (event.key === "Escape") return;
    if (["Control", "Alt", "Shift", "Meta"].includes(event.key)) {
      event.preventDefault();
      return;
    }
    const base = shortcutBaseKey(event);
    if (!base) return;
    event.preventDefault();
    event.stopPropagation();
    const parts = [];
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    parts.push(base);
    captured = parts.join("+");
    box.textContent = "⚡ " + pretty(captured);
    statusEl.textContent = "已捕获：" + pretty(captured) + "，点击「保存设置」立即生效。";
  };
  window.addEventListener("keydown", onKeyDown, true);
  openModal({
    title: "修改悬浮窗全局热键",
    sub: "在游戏中随时免 Alt+Tab 呼出或收起迷你控制舱",
    body: h("div", null, box, statusEl, hint),
    onCleanup: () => window.removeEventListener("keydown", onKeyDown, true),
    footer: [
      button("恢复默认 (Alt+~)", async () => {
        await saveOptions({ overlayShortcut: "Alt+`" });
        closeModal();
        render();
        syncChannel?.postMessage({ type: "settings-changed" });
        notify("已恢复默认呼出热键 Alt+~。", "success");
      }, "ghost"),
      button("取消", closeModal, "ghost"),
      button("保存设置", async () => {
        await saveOptions({ overlayShortcut: captured });
        closeModal();
        render();
        syncChannel?.postMessage({ type: "settings-changed" });
        notify("悬浮窗呼出热键已更新为 " + pretty(prefs?.options?.overlayShortcut || captured) + "。", "success");
      }, "primary")
    ]
  });
  setTimeout(() => box.focus(), 30);
}

function overlayTransparencyControl(transparency) {
  const range = h("input", { type: "range", min: 0, max: 25, step: 1, "aria-label": "悬浮窗透明度" });
  range.value = transparency ?? 16;
  const amount = h("span", { class: "mono", "aria-hidden": "true" });
  function show() {
    amount.textContent = range.value + "%";
    range.setAttribute("aria-valuetext", amount.textContent);
  }
  show();
  range.oninput = show;
  range.onchange = async () => {
    range.disabled = true;
    try {
      await saveOptions({ overlayTransparency: Number(range.value) });
      syncChannel?.postMessage({ type: "settings-changed" });
    } catch (error) {
      range.value = prefs?.options?.overlayTransparency ?? 16;
      notify(String(error), "error");
    } finally {
      show();
      range.disabled = false;
    }
  };
  return h("label", "overlay-transparency", range, amount);
}

function renderSettings() {
  const section = h("section", { "aria-label": pages.settings[0] });
  section.append(pageHeader("应用设置", "自定义外观主题、启动自动化行为与网络代理连接"));
  if (!prefs) {
    section.append(empty("正在读取设置…", button("重试", loadSettings, "primary")));
    return section;
  }
  const options = prefs.options;
  const isLight = document.body.classList.contains("theme-light");
  const themeSeg = h("div", { class: "seg", role: "group", "aria-label": "界面主题" },
    [["dark", "暗色", "moon"], ["light", "浅色", "sun"]].map(([val, text, ico]) => {
      const active = (val === "light") === isLight;
      return h("button", {
        class: active ? "active" : "",
        type: "button",
        "aria-pressed": String(active),
        onclick: () => {
          setTheme(val === "light");
          render();
        }
      }, icon(ico, 13), text);
    }));
  const swatchRow = h("div", { class: "accent-swatches", role: "group", "aria-label": "主题点缀色" },
    accentOptions.map(([key, label, hex]) => {
      const active = currentAccent === key;
      return h("button", {
        class: "accent-swatch" + (active ? " active" : ""),
        type: "button",
        "aria-pressed": String(active),
        onclick: () => {
          applyAccent(key);
          render();
        }
      }, h("i", { style: "background:" + hex }), label);
    }));
  const mode = selectControl(prefs.proxyMode, [["system", "系统代理"], ["direct", "直连"], ["custom", "手动代理"]], () => { address.hidden = mode.value !== "custom"; }, "代理模式");
  const address = h("input", { class: "text-input mono", type: "text", placeholder: "http://127.0.0.1:7890", "aria-label": "代理地址", style: "width:210px" });
  address.value = prefs.proxyAddress;
  address.hidden = prefs.proxyMode !== "custom";
  const proxy = () => ({ proxyMode: mode.value, proxyAddress: address.value });
  const panel = (id, title, ico, ...rows) => h("div", { class: "panel-box", id }, h("div", "panel-header", h("h3", "panel-title", h("span", "pt-icon", icon(ico)), title)), rows);
  const nav = h("nav", { class: "settings-nav", "aria-label": "设置分组" },
    [["#sec-appearance", "外观与视觉", "sun"], ["#sec-behavior", "运行与自动化", "game"], ["#sec-network", "下载与网络", "download"]].map(([href, text, ico]) =>
      h("a", {
        href,
        onclick: (e) => {
          e.preventDefault();
          document.querySelector(href)?.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }, icon(ico, 14), text)));
  const stack = h("div", "settings-stack",
    panel("sec-appearance", "外观与视觉", "sun",
      settingsRow("明暗模式", "切换深色沉浸界面或明亮日间界面。", themeSeg),
      settingsRow("主题点缀色", "自定义主按钮、导航指示条与焦点高亮色彩风格。", swatchRow),
      settingsRow("窗口材质", "开启主窗口云母、悬浮窗毛玻璃与顶部柔光。",
        toggle(options.visualEffects !== false, "启用窗口材质", async (value) => {
          await saveOptions({ visualEffects: value });
          await applyTheme(document.body.classList.contains("theme-light"));
          syncChannel?.postMessage({ type: "settings-changed" });
        })),
      settingsRow("悬浮窗透明度", null, overlayTransparencyControl(options.overlayTransparency)),
      settingsRow("关闭窗口时", "选择点击右上角关闭按钮时的默认动作。", selectControl(options.closeBehavior ?? "ask",
        [["ask", "每次询问"], ["minimize", "最小化到系统托盘"], ["exit", "退出程序"]],
        (value) => saveOptions({ closeBehavior: value }), "关闭窗口时"))),
    panel("sec-behavior", "运行与自动化", "game",
      settingsRow("游戏内悬浮控制小窗", "启用全局热键，在无边框全屏游戏上方直接开关功能与调节数值，免切屏操作。",
        toggle(options.overlayEnabled !== false, "启用游戏内悬浮窗", async (value) => {
          await saveOptions({ overlayEnabled: value });
          if (value) await invoke("show_overlay", { collapsed: true, focus: false }).catch((err) => notify(String(err), "error"));
          syncChannel?.postMessage({ type: "settings-changed" });
        })),
      settingsRow("悬浮窗全局呼出热键", "在游戏内按下此组合键即可呼出悬浮窗，再次按下收起为悬浮球并返回游戏。",
        h("span", "kbd", String(options.overlayShortcut || "Alt+`").replace(/\+`$/, "+~")),
        button("修改热键", openOverlayShortcutModal, "secondary")),
      settingsRow("游戏连接后显示悬浮球", "鼠标移到悬浮球上即可展开控制面板。",
        toggle(options.autoShowOverlay !== false, "自动显示悬浮球", (value) => saveOptions({ autoShowOverlay: value }))),
      settingsRow("开机自动启动", "登录 Windows 后自动在后台准备就绪。", toggle(prefs.autoStart, "开机启动", async (value) => {
        await invoke("set_startup", { enabled: value });
        prefs.autoStart = value;
      })),
      settingsRow("默认以管理员权限运行修改器", "避免游戏以管理员身份运行时系统拦截热键或内存修改。", toggle(Boolean(options.runAsAdmin), "管理员权限运行修改器", (value) => saveOptions({ runAsAdmin: value }))),
      settingsRow("游戏退出后自动关闭修改器", "检测到已连接的游戏退出约 12 秒后，自动停止后台修改器。", toggle(options.autoStopTrainer !== false, "自动关闭修改器", (value) => saveOptions({ autoStopTrainer: value }))),
      settingsRow("修改器新版提醒", "当库中已下载的修改器发布新版本时推送通知。", toggle(options.notifyUpdates, "更新通知", (value) => saveOptions({ notifyUpdates: value })))),
    panel("sec-network", "下载与网络", "download",
      settingsRow("下载保存目录", prefs.downloadDirectory,
        button("选择目录", () => changeDownloadDirectory()),
        button("恢复默认", () => changeDownloadDirectory(true), "ghost"),
        button("打开", () => invoke("open_downloads"), "ghost", "folder")),
      settingsRow("同时下载任务数", null, selectControl(options.maxConcurrent, [1, 2, 3, 4, 5].map((n) => [n, n + " 个"]), (value) => saveOptions({ maxConcurrent: Number(value) }), "同时下载数")),
      settingsRow("网络代理", "用于连接 FLiNG 官网与功能翻译服务。", mode, address,
        button("测试连接", async () => { await invoke("test_connection", proxy()); notify("可以连接 FLiNG。", "success"); }),
        button("保存代理", async () => { await invoke("save_settings", proxy()); await loadSettings(); notify("已保存代理设置。", "success"); }, "primary"))));
  section.append(h("div", "settings-layout", nav, stack));
  return section;
}

const forcedColors = matchMedia("(forced-colors: active)");
const reducedTransparency = matchMedia("(prefers-reduced-transparency: reduce)");
let appearanceRevision = 0;

async function applyTheme(light) {
  document.body.classList.toggle("theme-light", light);
  const background = getComputedStyle(document.body).getPropertyValue("--bg-sidebar").trim();
  const caption = forcedColors.matches ? null : Number.parseInt(background.slice(1), 16);
  const effects = prefs?.options?.visualEffects !== false && !forcedColors.matches && !reducedTransparency.matches;
  const revision = ++appearanceRevision;
  document.body.classList.toggle("window-effects", effects);
  if (!effects) document.body.classList.remove("mica-chrome");
  const mica = await invoke("set_window_appearance", { light, caption, mica: effects }).catch(() => false);
  if (revision === appearanceRevision) document.body.classList.toggle("mica-chrome", mica === true);
}

function setTheme(light) {
  void applyTheme(light);
  try { localStorage.setItem("trainerdock.theme", light ? "light" : "dark"); } catch {}
}

/* ----------------------------------------------------------------- details */

async function openDetails(trainer, trigger, tab = "options", panelFile = null, panel = null) {
  closeMenu();
  const inline = view === "catalog" || view === "library";
  const content = $("main-content");
  const returnScroll = selection?.returnScroll ?? content.scrollTop;
  if (selection?.trainer.id !== trainer.id || drawerTrigger?.closest("#detail-drawer")) {
    drawerTrigger = trigger || document.activeElement;
  }
  const cachedOpts = cachedOptionsMap.get(trainer.id);
  selection = { trainer, tab, panelFile, panel, inline, returnScroll, options: cachedOpts };
  renderActiveSessionBar();
  const drawer = $("detail-drawer");
  if (inline) {
    content.hidden = true;
    content.after(drawer);
    drawer.classList.add("drawer-inline");
    drawer.setAttribute("role", "region");
    drawer.removeAttribute("aria-modal");
  } else {
    $("drawer-backdrop").classList.add("open");
  }
  renderDetails();
  $("detail-drawer").focus();
  if (cachedOpts?.length && tab !== "files") void translateOptions(selection);
  await Promise.all([loadDetails(selection), refreshTrainerPanel(selection)]);
}

async function loadDetails(current) {
  try {
    const data = await invoke("details", { id: current.trainer.id, includeHistory: true });
    metadata.set(data.trainer.id, data.trainer);
    rememberOptionsLocal(data.trainer.id, data.options);
    if (selection !== current) return;
    current.trainer = data.trainer;
    current.history = data.history;
    current.options = data.options;
    current.historyError = false;
    markLatest(data.trainer.id, data.latestVersion);
    saveMetadata();
    render();
  } catch {
    current.historyError = true;
  }
  if (selection === current) {
    renderDetails();
    if (current.tab !== "files" && !current.translationAttempted) void translateOptions(current);
  }
}

function closeDetails(restoreFocus = true) {
  if (!selection) return;
  const { inline, trainer, returnScroll } = selection;
  selection = null;
  const backdrop = $("drawer-backdrop");
  if (inline) {
    const drawer = $("detail-drawer");
    drawer.classList.remove("drawer-inline");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-modal", "true");
    backdrop.append(drawer);
    $("main-content").hidden = false;
    if (restoreFocus) $("main-content").scrollTop = returnScroll;
  }
  backdrop.classList.remove("open");
  renderActiveSessionBar();
  if (restoreFocus) {
    const trigger = inline
      ? $("main-content").contains(drawerTrigger) ? drawerTrigger
        : $("main-content").querySelector(`[data-${view}-game="${trainer.id}"]`)
      : drawerTrigger?.isConnected ? drawerTrigger : null;
    (trigger || document.querySelector(".nav-item.active"))?.focus({ preventScroll: inline });
  }
  drawerTrigger = null;
}

function setDrawerTab(tab) {
  const current = selection;
  if (current.tab === tab) return;
  current.tab = tab;
  $("detail-drawer").querySelector(".drawer-body").scrollTop = 0;
  renderDetails();
  renderActiveSessionBar();
  if (tab === "panel") void refreshTrainerPanel(current);
  if (tab === "saves") { void refreshSaves(current); return; }
  if (tab !== "files" && !current.translationAttempted) void translateOptions(current);
}

async function refreshTrainerPanel(current) {
  if (current.panelRefresh) {
    current.panelRefreshAgain = true;
    return current.panelRefresh;
  }
  current.panelRefresh = (async () => {
    do {
      current.panelRefreshAgain = false;
      await readTrainerPanel(current);
    } while (selection === current && current.panelRefreshAgain);
  })();
  try {
    await current.panelRefresh;
  } finally {
    current.panelRefresh = null;
  }
}

async function readTrainerPanel(current) {
  current.lastPanelRead = Date.now();
  const panel = await invoke("trainer_panel", { id: current.trainer.id }).catch(() => undefined);
  if (selection !== current || panel === undefined) return;
  const previous = current.panel?.session;
  const next = panel?.session;
  const sameSession = previous && next && previous.instanceId === next.instanceId && previous.rootId === next.rootId && previous.key === next.key;
  if ((next && next.gameConnection !== "waitingForGame") || (previous && !next)) clearGameLaunch(current.trainer.id);
  const nativeControls = current.tab === "panel" && next?.ready
    ? await invoke("trainer_panel_controls", { id: current.trainer.id }).catch(() => sameSession ? (current.nativeControls || []) : [])
    : [];
  if (selection !== current) return;
  const controlsChanged = JSON.stringify(current.nativeControls || []) !== JSON.stringify(nativeControls);
  current.nativeControls = nativeControls;
  if (current.panel && panel && previous?.ready === next?.ready &&
      previous?.gameConnection === next?.gameConnection && previous?.background === next?.background &&
      previous?.instanceId === next?.instanceId && previous?.rootId === next?.rootId && previous?.key === next?.key &&
      current.panel.numLock === panel.numLock && current.panel.hostElevated === panel.hostElevated &&
      current.panel.antiCheat === panel.antiCheat && !controlsChanged) return;
  if (panel === current.panel && !controlsChanged) return;
  current.panel = panel;
  if (!sameSession || next?.gameConnection !== "connected") {
    current.panelDrafts?.clear();
    for (const [field, message] of current.panelFeedback || []) {
      if (!sameSession || !message.error) current.panelFeedback.delete(field);
    }
  }
  if (next?.gameConnection === "connected" && nativeControls.length) {
    const sessionToken = next.key + ":" + next.rootId;
    const presetCfg = trainerPresets.get(current.trainer.id);
    const autoPreset = presetCfg?.auto && presetCfg.items.find((p) => p.name === presetCfg.auto);
    if (autoPreset && current.autoAppliedSession !== sessionToken) {
      current.autoAppliedSession = sessionToken;
      void applyPresetControls(current, autoPreset, true);
    }
    if (!prefs?.gameExecutables?.[current.trainer.id]) {
      void loadSettings();
    }
  }
  renderActiveSessionBar();
  renderDetails();
}

function needsAdmin(panel, file) {
  return prefs?.options?.runAsAdmin || (file?.key === panel.versionKey && panel.requiresAdmin);
}

function detailFile(current) {
  const { trainer, panel } = current;
  const session = panel?.session;
  const target = session || current.panelFile;
  const files = localFiles(trainer.id);
  const selected = target && files.find((file) => file.key === target.key && file.rootId === target.rootId);
  if (session) return selected;
  return selected || preferredFile(trainer.id);
}

function detailActions(current, file) {
  const { trainer, panel } = current;
  const session = panel?.session;
  const action = (label, run, variant, ico, disabled = false) => {
    const control = button(label, async () => {
      if (current.actionPending) return;
      current.actionPending = true;
      renderDetails();
      try {
        await run();
      } finally {
        current.actionPending = false;
        if (selection === current) {
          await refreshTrainerPanel(current);
          if (selection === current) renderDetails();
        }
      }
    }, variant, ico);
    control.disabled = disabled || Boolean(current.actionPending);
    return control;
  };
  const exeName = prefs?.gameExecutables?.[trainer.id];
  if (trainerStops.get(trainer.id)?.pending) return [stopButton(trainer, trainerStops.get(trainer.id))];
  if (session) return [
    session.gameConnection === "waitingForGame" && (exeName || gameLaunchAttempts.has(trainer.id))
      ? gameLaunchActions(trainer.id)
      : null,
    overlayEntry(),
    action(session.background ? "显示原窗口" : "转入后台",
      () => invoke("set_trainer_panel_background", { id: trainer.id, background: !session.background }),
      "secondary", null, !session.ready),
    stopButton(trainer, session, current.actionPending)
  ];
  const transfer = transfers.get(trainer.id);
  if (!file || isRunning(file) ||
      !/\.exe$/i.test(file.name) || transfer?.status === "active" || transfer?.status === "queued") {
    return [quickAction(trainer)];
  }
  const adminRequired = panel && needsAdmin(panel, file) && !panel.hostElevated;
  const latest = updates.get(trainer.id);
  return [
    latest ? action("更新", () => enqueueDownload(trainer, latest.key), "secondary", "up") : null,
    adminRequired
      ? action("以管理员身份重启", () => invoke("restart_elevated"), "primary", "shieldCheck")
      : exeName
        ? action("启动游戏 + 修改器", () => launchTogether(trainer, file), "primary", "game")
        : null,
    !adminRequired
      ? action(exeName ? "仅启动修改器" : "启动", () => {
        if (current.tab !== "panel" && panel) setDrawerTab("panel");
        return launchFile(trainer, file, panel ? true : undefined);
      }, exeName ? "secondary" : "primary", "play")
      : null,
    action("原窗口启动", async () => {
      await launchFile(trainer, file, false);
      await pollRunning();
    }, "ghost"),
    current.tab === "panel" ? overlayEntry() : null
  ];
}

function gameConnectionLabel(session) {
  if (session.gameConnection === "connected") return "已连接";
  if (session.gameConnection === "waitingForTrainer") return "已检测到游戏，等待修改器连接";
  return "等待游戏启动";
}

function savePinnedControls() {
  try {
    localStorage.setItem("trainerdock.pinnedControls.v1", JSON.stringify([...pinnedControls].map(([id, set]) => [id, [...set]])));
    syncChannel?.postMessage({ type: "pins-updated" });
  } catch {}
}

function togglePinControl(trainerId, field) {
  let set = pinnedControls.get(trainerId);
  if (!set) {
    set = new Set();
    pinnedControls.set(trainerId, set);
  }
  if (set.has(field)) set.delete(field);
  else set.add(field);
  savePinnedControls();
  if (selection?.trainer.id === trainerId) renderDetails();
}

function saveTrainerPresets() {
  try {
    localStorage.setItem("trainerdock.presets.v1", JSON.stringify([...trainerPresets]));
    syncChannel?.postMessage({ type: "presets-updated" });
  } catch {}
}

let pendingPanelActions = 0;

async function invokePanelAction(command, args) {
  pendingPanelActions++;
  try {
    return await invoke(command, args);
  } finally {
    pendingPanelActions--;
    syncChannel?.postMessage({ type: "panel-changed" });
  }
}

async function applyPresetControls(current, preset, silent = false) {
  const id = current.trainer.id;
  let applied = 0;
  for (const item of preset.controls) {
    try {
      const payload = { id, key: item.key, label: item.label };
      if (item.checked !== undefined && item.checked !== null) payload.checked = item.checked;
      if (item.value !== undefined && item.value !== null) payload.value = item.value;
      await invokePanelAction("apply_trainer_panel_control", payload);
      applied++;
    } catch {}
  }
  if (applied > 0) {
    notify((silent ? "已自动启用预设「" : "已应用预设「") + preset.name + "」（" + applied + " 项）", "success");
  } else if (!silent) {
    notify("未能应用预设，请确认游戏已连接。", "warn");
  }
  if (selection === current) await refreshTrainerPanel(current);
}

function openSavePresetModal(current, nativeControls) {
  const activeItems = nativeControls
    .filter((c) => c.checked === true || (c.value !== null && current.panelDrafts?.has(JSON.stringify([c.key, c.label]))))
    .map((c) => ({
      key: c.key,
      label: c.label,
      checked: c.checked,
      value: current.panelDrafts?.get(JSON.stringify([c.key, c.label])) ?? c.value
    }));
  if (!activeItems.length) {
    notify("请先开启至少一项功能开关，再保存为预设方案。", "warn");
    return;
  }
  const id = current.trainer.id;
  const cfg = trainerPresets.get(id) || { auto: null, items: [] };
  const nameInput = h("input", { class: "text-input", type: "text", maxlength: 24, placeholder: "例如：开荒减负 / 刷材料", value: "预设 " + (cfg.items.length + 1), style: "width:100%" });
  const autoCheck = h("input", { type: "checkbox" });
  autoCheck.checked = !cfg.auto;
  openModal({
    title: "保存修改器预设方案",
    sub: "将保存当前开启的 " + activeItems.length + " 项功能状态",
    body: h("div", { style: "display:grid;gap:12px;margin-top:6px" },
      nameInput,
      h("label", { style: "display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer" },
        autoCheck, "检测到游戏连接后自动启用此预设")),
    footer: [
      button("取消", closeModal, "ghost"),
      button("保存预设", () => {
        const name = nameInput.value.trim();
        if (!name) return;
        const nextItems = cfg.items.filter((p) => p.name !== name);
        nextItems.push({ name, controls: activeItems });
        const nextAuto = autoCheck.checked ? name : cfg.auto;
        trainerPresets.set(id, { auto: nextAuto, items: nextItems });
        saveTrainerPresets();
        current.selectedPreset = name;
        closeModal();
        renderDetails();
        notify("已保存预设「" + name + "」。", "success");
      }, "primary")
    ]
  });
  setTimeout(() => nameInput.select(), 30);
}

function shortcutBaseKey(event) {
  const code = event.code || "";
  let m;
  if ((m = /^F([1-9]|1[0-2])$/.exec(code))) return "F" + m[1];
  if ((m = /^Digit([0-9])$/.exec(code))) return m[1];
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1];
  if ((m = /^Numpad([0-9])$/.exec(code))) return "Num " + m[1];
  const codeMap = {
    NumpadAdd: "Num +", NumpadSubtract: "Num -", NumpadMultiply: "Num *", NumpadDivide: "Num /", NumpadDecimal: "Num .",
    Insert: "Insert", Delete: "Delete", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
    Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
    Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`"
  };
  if (codeMap[code]) return codeMap[code];
  const raw = event.key || "";
  if (/^f([1-9]|1[0-2])$/i.test(raw)) return raw.toUpperCase();
  if (raw.length === 1 && /[a-z0-9]/i.test(raw)) return raw.toUpperCase();
  return "";
}

async function applyCompactHotkeysFor(trainerId, sourceItems, clear = false) {
  const items = sourceItems.map((it) => [it.key, it.label]);
  prefs = await invoke("apply_compact_hotkeys", { id: trainerId, items, clear });
  syncChannel?.postMessage({ type: "panel-changed" });
  if (selection?.trainer.id === trainerId) renderDetails();
  const count = (prefs?.hotkeyBindings?.[trainerId] || []).length;
  notify(clear ? "已恢复原版默认热键。" : "已自动生成 " + count + " 项免小键盘全局热键（如 Alt+1~0）。", "success");
}

function openHotkeyBindModal(trainerId, key, label, displayName) {
  const currentBindings = prefs?.hotkeyBindings?.[trainerId] || [];
  const existing = currentBindings.find((b) => b.key === key && b.label === label)?.shortcut || "";
  let captured = existing;
  const box = h("div", { class: "hotkey-capture-box", tabindex: "0", role: "button", "aria-label": "按下快捷键" },
    captured ? "⚡ " + captured : "请直接按下快捷键（如 F8 或 Alt+1）");
  const statusEl = h("p", { class: "muted", style: "margin:0 0 6px;font-size:12px" },
    "支持 F1~F12、小键盘、Insert/Delete/Home/End/PgUp/PgDn 单键，或 Ctrl / Alt / Shift + 数字/字母组合键。");
  const hint = h("p", { class: "muted", style: "margin:0;font-size:11.5px" },
    "提示：若修改器已启动，保存后立即在游戏内全局生效；若游戏以管理员运行，请确保 TrainerDock 也以管理员权限运行。");
  const onKeyDown = (event) => {
    if (event.key === "Escape") return;
    if (["Control", "Alt", "Shift", "Meta"].includes(event.key)) {
      event.preventDefault();
      return;
    }
    const base = shortcutBaseKey(event);
    if (!base) return;
    event.preventDefault();
    event.stopPropagation();
    const parts = [];
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    parts.push(base);
    captured = parts.join("+");
    box.textContent = "⚡ " + captured;
    statusEl.textContent = "已捕获：" + captured + "，点击下方「保存热键」即可生效。";
  };
  window.addEventListener("keydown", onKeyDown, true);
  openModal({
    title: "自定义全局热键",
    sub: displayName + (key ? "（原热键 " + key + "）" : ""),
    body: h("div", null, box, statusEl, hint),
    onCleanup: () => window.removeEventListener("keydown", onKeyDown, true),
    footer: [
      existing ? button("清除绑定", async () => {
        prefs = await invoke("set_hotkey_binding", { id: trainerId, key, label, shortcut: null });
        syncChannel?.postMessage({ type: "panel-changed" });
        closeModal();
        if (selection?.trainer.id === trainerId) renderDetails();
        notify("已清除自定义热键。", "info");
      }, "danger") : null,
      button("取消", closeModal, "ghost"),
      button("保存热键", async () => {
        if (!captured) {
          notify("请先按下要绑定的快捷键。", "warn");
          return;
        }
        prefs = await invoke("set_hotkey_binding", { id: trainerId, key, label, shortcut: captured });
        syncChannel?.postMessage({ type: "panel-changed" });
        const saved = (prefs?.hotkeyBindings?.[trainerId] || []).find((b) => b.key === key && b.label === label)?.shortcut || captured;
        closeModal();
        if (selection?.trainer.id === trainerId) renderDetails();
        notify("已绑定全局热键 " + saved + "。", "success");
      }, "primary")
    ]
  });
  setTimeout(() => box.focus(), 30);
}

function trainerPanelTab(current, file) {
  const { trainer, panel } = current;
  const { session, hostElevated } = panel;
  const executable = file && /\.exe$/i.test(file.name) ? file : null;
  const nativeControls = current.nativeControls || [];
  const shortcuts = nativeControls.length ? nativeControls : (session?.shortcuts || []);
  const waitingForGame = session?.ready && session.gameConnection !== "connected";
  const adminBlocked = !session && executable && needsAdmin(panel, file) && !hostElevated;
  let emptyMessage;
  if (!session) {
    emptyMessage = executable && isRunning(executable) ? "请先关闭原窗口，再点「启动」。"
      : !file ? "请先下载修改器。"
        : !executable ? "请先解压修改器。"
          : adminBlocked ? "此修改器需要管理员权限才能在后台挂起控制。"
            : "请启动修改器";
  } else if (!session.ready) {
    emptyMessage = "正在等待修改器窗口…";
  } else if (!waitingForGame && !shortcuts.length) {
    emptyMessage = "当前版本暂无可用的快捷键，请点击「显示原窗口」。";
  }
  if (emptyMessage) {
    return h("section", { class: "trainer-panel-empty", "aria-label": "修改器控制面板" },
      h("div", "trainer-panel-empty-box",
        h("p", { class: "muted", role: "status" }, emptyMessage),
        adminBlocked ? h("div", "trainer-panel-empty-actions",
          button("以管理员身份重启", () => invoke("restart_elevated"), "primary", "shieldCheck"),
          button("原窗口启动", () => launchFile(trainer, executable, false), "secondary", "play")) : null));
  }

  const pinnedSet = pinnedControls.get(trainer.id) || new Set();
  const activeCount = shortcuts.filter((item) => item.checked === true).length;
  const catFilter = current.panelCategory || "all";
  const sorted = [...shortcuts].sort((a, b) => {
    const pa = pinnedSet.has(JSON.stringify([a.key, a.label]));
    const pb = pinnedSet.has(JSON.stringify([b.key, b.label]));
    return Number(pb) - Number(pa);
  }).filter((item) => {
    if (catFilter === "all") return true;
    if (catFilter === "active") return item.checked === true;
    const field = JSON.stringify([item.key, item.label]);
    if (catFilter === "pinned") return pinnedSet.has(field);
    const name = translatedOptions.get(item.label) || item.label;
    return controlCategory(item.label, name) === catFilter;
  });

  const rows = sorted.map(({ label, key, checked, enabled, value, switchable }) => {
    const name = translatedOptions.get(label) || label;
    if (enabled !== undefined) {
      return trainerNativeControl(current, { name, key, label, checked, enabled: enabled && !waitingForGame, value, switchable });
    }
    const isToggle = /^(?:infinite\b|god mode\b|invincib|instant .+ cooldown|no .+ cooldown|无限|无敌|法术瞬间冷却|变身瞬间冷却)/i.test(label);
    const action = isToggle ? "切换" : "执行";
    const field = JSON.stringify([key, label]);
    const pendingKey = JSON.stringify([session.instanceId, field]);
    const pending = current.panelControlsPending ??= new Set();
    const feedback = panelRowFeedback(current, field);
    const control = button(action, async () => {
      if (pending.has(pendingKey)) return;
      pending.add(pendingKey);
      control.disabled = true;
      const keyButton = kbdNode.querySelector(".panel-key-action");
      if (keyButton) keyButton.disabled = true;
      try {
        await runPanelControl(current, field, name, key, {}, "trigger_trainer_panel_shortcut", {});
      } catch (error) {
        feedback.show(String(error), true);
      } finally {
        pending.delete(pendingKey);
        const active = current.panel?.session;
        control.disabled = active?.gameConnection !== "connected";
        if (keyButton) keyButton.disabled = control.disabled;
        if (!control.isConnected && selection === current) renderDetails();
        if (selection === current) await refreshTrainerPanel(current);
      }
    }, "secondary");
    control.disabled = waitingForGame || pending.has(pendingKey);
    panelActions.bind(control, trainer.id, session.instanceId, field);
    control.dataset.shortcut = key;
    control.title = action + "「" + name + "」";
    control.setAttribute("aria-label", action + " " + name + "（" + key + "）");
    const kbdNode = panelKeyButtons(trainer.id, key, label, name, control);
    kbdNode.append(panelActions.copyButton(trainer.id, session.instanceId, field));
    return h("li", "trainer-shortcut", h("span", { class: "trainer-shortcut-name", title: name === label ? null : label }, name), kbdNode, control, feedback.node);
  });

  const existingBindings = prefs?.hotkeyBindings?.[trainer.id] || [];
  const hasNumpadKeys = shortcuts.some((s) => /(?:^|\+)Num\s|数字键|數字鍵/i.test(s.key || ""));
  const elevationBanner = !hostElevated ? h("div", "panel-assist-banner warn",
    h("span", null, "当前未以管理员权限运行 — 若游戏内按键或功能不生效，请提权重启客户端。"),
    button("以管理员身份重启", () => invoke("restart_elevated"), "primary", "shieldCheck")) : null;
  const numlockBanner = panel.numLock === false && hasNumpadKeys && existingBindings.length < 3
    ? h("div", "panel-assist-banner",
      h("span", null, "检测到键盘 NumLock 已关闭，原版小键盘热键（Num 0~9）不会响应。"),
      h("div", "row-actions",
        button("开启 NumLock", async () => {
          const ok = await invoke("enable_num_lock");
          if (selection === current) await refreshTrainerPanel(current);
          notify(ok ? "已开启键盘 NumLock。" : "无法自动切换 NumLock，请按物理键盘 NumLock 键。", ok ? "success" : "warn");
        }, "primary"),
        button("免小键盘 (Alt+1~0)", () => applyCompactHotkeysFor(trainer.id, shortcuts, false), "secondary")))
    : null;

  const antiCheatBanner = panel.antiCheat ? h("div", "panel-assist-banner warn",
    h("span", null, "检测到游戏目录包含 " + panel.antiCheat + " 反作弊组件 — 请务必在单机离线或绕过反作弊模式下使用，切勿进入联机模式。")) : null;

  let presetsBar = null;
  if (!waitingForGame) {
    const cfg = trainerPresets.get(trainer.id) || { auto: null, items: [] };
    const selectedName = current.selectedPreset && cfg.items.some((p) => p.name === current.selectedPreset)
      ? current.selectedPreset
      : (cfg.auto || cfg.items[0]?.name || "");
    current.selectedPreset = selectedName;
    const selectedPreset = cfg.items.find((p) => p.name === selectedName);
    const statusBadge = h("div", "panel-conn-group",
      h("span", "panel-conn-pill", h("i", "panel-conn-dot"), gameConnectionLabel(session)),
      activeCount ? h("span", "tag tag-green", "已开启 " + activeCount + " 项") : null);
    presetsBar = h("div", "panel-presets-bar",
      h("div", "panel-presets-left",
        statusBadge,
        nativeControls.length ? (cfg.items.length
          ? selectControl(selectedName, cfg.items.map((p) => [p.name, p.name + (cfg.auto === p.name ? "（自动）" : "")]), (val) => {
            current.selectedPreset = val;
            renderDetails();
          }, "选择预设方案")
          : h("span", { class: "muted", style: "font-size:12px" }, "可将当前开启组合存为预设")) : null,
        nativeControls.length && selectedPreset ? button("应用", () => applyPresetControls(current, selectedPreset, false), "primary", "check") : null,
        nativeControls.length && selectedPreset ? button(cfg.auto === selectedPreset.name ? "取消自动" : "设为自动", () => {
          cfg.auto = cfg.auto === selectedPreset.name ? null : selectedPreset.name;
          trainerPresets.set(trainer.id, cfg);
          saveTrainerPresets();
          renderDetails();
        }, "ghost") : null,
        nativeControls.length && selectedPreset ? iconButton("trash", "删除此预设", () => {
          cfg.items = cfg.items.filter((p) => p.name !== selectedPreset.name);
          if (cfg.auto === selectedPreset.name) cfg.auto = null;
          trainerPresets.set(trainer.id, cfg);
          saveTrainerPresets();
          current.selectedPreset = cfg.items[0]?.name || "";
          renderDetails();
        }) : null),
      nativeControls.length ? h("div", "panel-presets-right",
        button("保存当前为预设", () => openSavePresetModal(current, nativeControls), "secondary")) : null);
  }

  const remapActions = h("div", "row-actions",
    hasNumpadKeys ? button("免小键盘 (Alt+1~0)", () => applyCompactHotkeysFor(trainer.id, shortcuts, false), "secondary") : null,
    existingBindings.length ? button("恢复默认键位", () => applyCompactHotkeysFor(trainer.id, shortcuts, true), "ghost") : null);

  let filterBar = null;
  if (shortcuts.length) {
    filterBar = h("div", "panel-filter-bar",
      shortcuts.length >= 6 && !waitingForGame ? filters(panelFilters(shortcuts.length, activeCount, pinnedSet.size), catFilter, (nextCat) => {
        current.panelCategory = nextCat;
        renderDetails();
      }) : null,
      remapActions);
  }

  const exeName = prefs?.gameExecutables?.[trainer.id];
  const waitBanner = waitingForGame ? h("div", "panel-assist-banner wait",
    h("span", { role: "status" }, gameConnectionLabel(session) + "（游戏连接后开关自动解锁，可先在下方预设热键）"),
    h("div", "row-actions",
      button(exeName ? "更换游戏程序" : "关联游戏 .exe", async () => {
        prefs = await invoke("choose_game_executable", { id: trainer.id, reset: false });
        renderDetails();
      }, exeName ? "ghost" : "primary", "folder"),
      button("查看原窗口", () => invoke("set_trainer_panel_background", { id: trainer.id, background: false }), "secondary"))) : null;

  const emptyCatText = catFilter === "pinned"
    ? "点击功能左侧 ☆ 即可收藏置顶到常用区。"
    : catFilter === "active"
      ? "当前暂无已开启的修改项。"
      : "该分类下暂无功能项。";

  return h("section", { class: "trainer-panel", "aria-label": "修改器控制面板" },
    antiCheatBanner,
    elevationBanner,
    numlockBanner,
    waitBanner,
    presetsBar,
    filterBar,
    rows.length ? h("ul", { class: "trainer-shortcuts" }, rows)
      : h("p", { class: "muted", style: "padding:18px 0;text-align:center" }, emptyCatText));
}

function panelRowFeedback(current, field) {
  const messages = current.panelFeedback ??= new Map();
  const node = h("p", { class: "trainer-panel-feedback muted", role: "status", "data-panel-feedback": field });
  const paint = (element, message) => {
    element.textContent = message?.text || "";
    element.classList.toggle("trainer-panel-feedback-error", message?.error === true);
  };
  const liveNode = () => [...document.querySelectorAll("[data-panel-feedback]")]
    .find((element) => element.dataset.panelFeedback === field);
  paint(node, messages.get(field));
  return {
    node,
    clear() {
      messages.delete(field);
      const live = selection === current && liveNode();
      if (live) paint(live, null);
    },
    show(text, error = false) {
      const session = current.panel?.session;
      if (selection !== current || !session) return;
      if (!error && session.gameConnection !== "connected") return;
      const message = { text, error };
      messages.set(field, message);
      const live = liveNode();
      if (live) paint(live, message);
      if (!error) setTimeout(() => {
        if (messages.get(field) !== message) return;
        messages.delete(field);
        if (selection === current) {
          const live = liveNode();
          if (live) paint(live, null);
        }
      }, 2400);
    },
  };
}

function panelKeyButtons(id, key, label, name, action) {
  const custom = (prefs?.hotkeyBindings?.[id] || []).find((b) => b.key === key && b.label === label)?.shortcut;
  const shortcut = custom || key;
  const execute = shortcut && action ? h("button", {
    class: "kbd-btn panel-key-action" + (custom ? " kbd-custom" : ""),
    type: "button", disabled: action.disabled,
    title: "执行「" + name + "」", "aria-label": "执行 " + name + "（" + shortcut + "）",
    onclick: () => action.click()
  }, shortcut) : null;
  const edit = h("button", {
    class: "kbd-btn kbd-edit", type: "button", title: "更改快捷键", "aria-label": "更改 " + name + " 的快捷键",
    onclick: () => openHotkeyBindModal(id, key, label, name)
  }, "改键");
  return h("span", "panel-key-buttons", execute, edit);
}

function stepNumericValue(raw, dir) {
  const num = Number.parseFloat(String(raw).trim());
  if (!Number.isFinite(num)) return raw;
  const hasDecimal = String(raw).includes(".");
  const abs = Math.abs(num);
  const delta = hasDecimal ? 0.5 : abs >= 10000 ? 1000 : abs >= 1000 ? 100 : abs >= 100 ? 10 : 1;
  let next = num + dir * delta;
  if (num >= 0 && next < (hasDecimal ? 0.1 : 0)) next = hasDecimal ? 0.1 : 0;
  return hasDecimal ? String(Math.round(next * 100) / 100) : String(Math.round(next));
}

function runPanelControl(current, field, name, key, changes, command, args) {
  const session = current.panel.session;
  const id = current.trainer.id;
  const context = { session, version: prefs?.version, game: labelFor(current.trainer), source: "主面板", name, key };
  return panelActions.apply(id, session.instanceId, field, context, changes, () =>
    invokePanelAction(command, { ...args, id, key, instanceId: session.instanceId, detailed: true }));
}

function trainerNativeControl(current, { name, key, label, checked, enabled, value, switchable }) {
  const field = JSON.stringify([key, label]);
  const feedback = panelRowFeedback(current, field);
  const drafts = current.panelDrafts ??= new Map();
  const pending = current.panelControlsPending ??= new Set();
  const id = current.trainer.id;
  const instanceId = current.panel.session.instanceId;
  const pendingKey = JSON.stringify([instanceId, field]);
  const disabled = !enabled || pending.has(pendingKey);
  const isSwitch = switchable ?? (checked !== null);
  const controls = h("div", "trainer-native-actions");
  const send = async (changes) => {
    if (!enabled || pending.has(pendingKey) || panelActions.busy(id, instanceId, field)) return;
    let switchUpdated = false;
    const session = current.panel.session;
    pending.add(pendingKey);
    for (const node of controls.querySelectorAll("button")) node.disabled = true;
    const keyButton = kbdNode.querySelector(".panel-key-action");
    if (keyButton) keyButton.disabled = true;
    try {
      const result = await runPanelControl(current, field, name, key, changes, "apply_trainer_panel_control", { label, followUp: true, ...changes });
      const active = current.panel?.session;
      if (!result || selection !== current || !active || active.instanceId !== instanceId || active.rootId !== session.rootId || active.key !== session.key) return;
      if (result.error) return;
      if (changes.value !== undefined && drafts.get(field) === changes.value) drafts.delete(field);
      if (typeof result.checked === "boolean") {
        const row = current.nativeControls?.find((item) => item.key === key && item.label === label);
        if (row) {
          row.checked = result.checked;
          switchUpdated = true;
        }
        feedback.clear();
      } else if (result.value !== null) feedback.clear();
    } catch (error) {
      if (current.panel?.session?.instanceId === instanceId) feedback.show(String(error), true);
    } finally {
      pending.delete(pendingKey);
      for (const node of controls.querySelectorAll("button")) node.disabled = !enabled;
      if (keyButton) keyButton.disabled = !enabled;
      if ((switchUpdated || !controls.isConnected) && selection === current) renderDetails();
      if (selection === current) await refreshTrainerPanel(current);
    }
  };
  let action;
  if (value !== null) {
    const input = h("input", {
      class: "trainer-number", type: "text", inputmode: "decimal", maxlength: 24,
      "aria-label": name + "的数值", "data-shortcut": field,
    });
    input.value = drafts.get(field) ?? value;
    input.disabled = !enabled;
    input.oninput = () => {
      if (input.value === value) drafts.delete(field);
      else drafts.set(field, input.value);
    };
    const stepBtn = (symbol, dir, aria) => h("button", {
      class: "num-step-btn",
      type: "button",
      disabled,
      title: aria,
      "aria-label": aria,
      onclick: () => {
        const nextVal = stepNumericValue(input.value, dir);
        input.value = nextVal;
        if (input.value === value) drafts.delete(field);
        else drafts.set(field, input.value);
        if (isSwitch && checked) void send({ value: input.value });
      }
    }, symbol);
    const form = h("form", "trainer-value-editor",
      stepBtn("−", -1, "减小 " + name),
      input,
      stepBtn("+", 1, "增大 " + name));
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!isSwitch || drafts.has(field)) void send({ value: input.value });
    };
    if (isSwitch) {
      input.onkeydown = (event) => {
        if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        form.requestSubmit();
      };
      controls.addEventListener("focusout", (event) => {
        const goingToKey = event.relatedTarget?.closest(".panel-key-action")?.closest("li") === controls.closest("li");
        if (!goingToKey && !controls.contains(event.relatedTarget) && drafts.has(field)) {
          void send({ value: drafts.get(field) });
        }
      });
    } else {
      action = h("button", { class: "btn btn-secondary btn-sm", type: "submit", disabled, "aria-label": "应用 " + name }, "应用");
      panelActions.bind(action, id, instanceId, field);
      form.append(panelActions.copyButton(id, instanceId, field), action);
    }
    controls.append(form);
  }
  if (isSwitch) {
    const toggle = button(h("span", { class: "trainer-switch-track", "aria-hidden": "true" }), () => {
      const retry = panelActions.retry(id, instanceId, field);
      const changes = retry?.checked === !checked ? { ...retry } : { checked: !checked };
      if (!checked && drafts.has(field)) changes.value = drafts.get(field);
      return send(changes);
    });
    toggle.classList.add("trainer-switch");
    toggle.setAttribute("role", "switch");
    if (checked !== null) toggle.setAttribute("aria-checked", String(checked));
    toggle.setAttribute("aria-label", name);
    toggle.dataset.shortcut = field;
    panelActions.bind(toggle, id, instanceId, field);
    toggle.disabled = disabled || checked === null;
    controls.append(panelActions.copyButton(id, instanceId, field), toggle);
    action = toggle;
  }
  const pinned = pinnedControls.get(current.trainer.id)?.has(field);
  const pinBtn = h("button", {
    class: "pin-btn" + (pinned ? " pinned" : ""),
    type: "button",
    title: pinned ? "取消常用置顶" : "置顶到常用区",
    "aria-label": (pinned ? "取消置顶 " : "置顶 ") + name,
    onclick: (event) => {
      event.stopPropagation();
      togglePinControl(current.trainer.id, field);
    }
  }, pinned ? "★" : "☆");
  const kbdNode = panelKeyButtons(current.trainer.id, key, label, name, action);
  return h("li", "trainer-shortcut trainer-shortcut-native" + (checked === true ? " is-active" : ""),
    h("div", "trainer-shortcut-head", pinBtn, h("span", "trainer-shortcut-name", name)),
    kbdNode,
    controls,
    feedback.node);
}

function detailVersionHeading(name, date, size, isLatest) {
  return h("div", null,
    h("strong", null, name),
    isLatest ? h("span", "tag tag-neutral detail-version-latest", "最新版") : null,
    h("div", "detail-version-meta muted", [date, size].filter(Boolean).join(" · ")));
}

function detailFileCard(trainer, file, version, isLatest = false) {
  const hash = h("div", "mono muted file-hash");
  const result = verified.get(trainer.id + ":" + file.key);
  if (result) hash.textContent = result.sha256;
  const runningNow = isRunning(file);
  return h("div", "file-card",
    h("div", "detail-file-header",
      detailVersionHeading(file.name, version?.date, fmtBytes(file.size), isLatest),
      h("span", "tag " + (runningNow ? "tag-green" : "tag-neutral"), runningNow ? "运行中" : "已下载")),
    hash,
    h("div", "row-actions",
      launchButton(trainer, file),
      button("打开位置", () => invoke("show_local_file", fileArgs(trainer.id, file)), "secondary", "folder"),
      button("SHA-256", async () => {
        const out = await invoke("verify_local", fileArgs(trainer.id, file));
        verified.set(trainer.id + ":" + file.key, out);
        hash.textContent = out.sha256 + (out.matches === true ? "  ✓ 与下载时一致" : out.matches === false ? "  ✕ 与下载时不一致" : "");
        hash.className = "mono file-hash " + (out.matches === false ? "hash-bad" : out.matches === true ? "hash-ok" : "muted");
      }, "secondary", "hash"),
      button("删除", () => removeFile(trainer, file), "danger", "trash")));
}

function renderOptionList(container, current) {
  const options = current.options || [];
  container.replaceChildren();
  if (!options.length) {
    container.append(h("p", "muted", current.historyError ? "暂时无法读取官网功能列表。"
      : current.options ? "官网暂无可展示的功能列表。" : "正在读取功能列表…"));
    return;
  }
  const trainerId = current.trainer.id;
  const preferred = preferredFile(trainerId);
  const session = current.panel?.session;
  if (preferred && /\.exe$/i.test(preferred.name) && !session) {
    container.append(h("div", "panel-assist-banner",
      h("span", null, "提示：请先启动修改器，热键与开关才会在游戏内生效。点击下方键位可提前改绑快捷键。"),
      button("启动并进入控制面板", () => launchFile(current.trainer, preferred), "primary", "play")));
  } else if (session) {
    container.append(h("div", "panel-assist-banner",
      h("span", null, "修改器正在后台运行，点击键位可改绑热键，或进入控制面板直接点击开关。"),
      button("切换到控制面板", () => setDrawerTab("panel"), "secondary")));
  }
  const list = h("ul", "detail-options-list");
  const countEl = h("span", "muted", "");
  const paintItems = () => {
    const bindings = prefs?.hotkeyBindings?.[trainerId] || [];
    const q = normalized(current.optionFilter || "");
    const visible = options.filter(({ key, label }) => {
      if (!q) return true;
      const chinese = translatedOptions.get(label) || "";
      return normalized(key + " " + label + " " + chinese).includes(q);
    });
    countEl.textContent = q ? visible.length + " / " + options.length + " 项" : "共 " + options.length + " 项";
    list.replaceChildren(...visible.map(({ key, label }) => {
      const chinese = translatedOptions.get(label);
      const display = chinese || label;
      const normKey = (key || "").replace("数字键", "Num").replace("數字鍵", "Num");
      const bound = bindings.find((b) => (b.key === key || b.key === normKey) && b.label === label)?.shortcut;
      const kbdBtn = h("button", {
        class: "kbd-btn" + (bound ? " kbd-custom" : ""),
        type: "button",
        title: bound ? "自定义全局热键 " + bound + "（点击修改）" : "点击改绑无小键盘全局热键",
        onclick: () => openHotkeyBindModal(trainerId, normKey || key, label, display)
      }, bound ? "⚡ " + bound : key);
      return h("li", null, kbdBtn, h("span", { title: chinese ? label : null }, display));
    }));
  };
  const hasNumpadOptions = options.some(({ key }) => /(?:^|\+)Num\s|数字键|數字鍵/i.test(key || ""));
  const hasBoundOptions = (prefs?.hotkeyBindings?.[trainerId] || []).length > 0;
  if (options.length >= 8 || hasNumpadOptions) {
    const filterInput = h("input", {
      class: "text-input",
      type: "text",
      placeholder: "筛选功能或快捷键（如 生命 / 倍率 / Num 1）",
      value: current.optionFilter || "",
      "aria-label": "筛选功能与快捷键"
    });
    filterInput.addEventListener("input", () => {
      current.optionFilter = filterInput.value;
      paintItems();
    });
    const normOptions = options.map(({ key, label }) => ({
      key: (key || "").replace("数字键", "Num").replace("數字鍵", "Num"),
      label
    }));
    container.append(h("div", "detail-options-toolbar",
      filterInput,
      countEl,
      hasNumpadOptions ? button("免小键盘 (Alt+1~0)", () => applyCompactHotkeysFor(trainerId, normOptions, false), "secondary") : null,
      hasBoundOptions ? button("恢复默认", () => applyCompactHotkeysFor(trainerId, normOptions, true), "ghost") : null));
  }
  paintItems();
  container.append(list);
  if (current.translatingOptions) {
    container.append(h("p", { class: "detail-translation-status muted", role: "status" }, "正在翻译功能名称…"));
  } else if (current.translationAttempted && options.some(({ label }) => !translatedOptions.has(label))) {
    container.append(h("div", "detail-translation-status",
      h("span", "muted", "暂未翻译的项目显示英文原文。"),
      button("重试翻译", () => translateOptions(current), "ghost")));
  }
}

async function translateOptions(current) {
  if (current.translatingOptions) return;
  const labels = [...new Set((current.options || []).map(({ label }) => label))]
    .filter((label) => !translatedOptions.has(label));
  if (!labels.length) return;
  const updateList = () => {
    const container = $("detail-options");
    if (selection === current && container) renderOptionList(container, current);
  };
  current.translatingOptions = true;
  updateList();
  try {
    const result = await invoke("translate_options", { labels });
    labels.forEach((label, index) => {
      const chinese = result[index];
      if (typeof chinese === "string" && /\p{Script=Han}/u.test(chinese)) translatedOptions.set(label, chinese);
    });
    while (translatedOptions.size > 1000) translatedOptions.delete(translatedOptions.keys().next().value);
    localStorage.setItem("trainerdock.optionTranslations", JSON.stringify([...translatedOptions]));
  } catch {
    // The source list stays available when translation or local storage fails.
  } finally {
    current.translatingOptions = false;
    current.translationAttempted = true;
    updateList();
    if (selection === current && current.tab === "panel") renderDetails();
  }
}

function filesTab(current) {
  const { trainer, history, historyError } = current;
  const files = localFiles(trainer.id);
  const latest = latestVersions.get(trainer.id);
  const versions = latest ? [latest, ...(history || [])] : (history || []);
  const transfer = transfers.get(trainer.id);
  const busy = transfer?.status === "active" || transfer?.status === "queued";
  const listed = new Set();
  const rows = versions.flatMap((version) => {
    if (listed.has(version.key)) return [];
    listed.add(version.key);
    const isLatest = version.key === latest?.key;
    const downloaded = files.filter((file) => file.key === version.key);
    if (downloaded.length) return downloaded.map((file) => detailFileCard(trainer, file, version, isLatest));

    const transferring = busy && (transfer.key ?? latest?.key) === version.key;
    const label = transferring ? (transfer.status === "queued" ? "排队中" : "下载中") : "下载";
    const download = button(label, () => enqueueDownload(trainer, version.key), isLatest ? "primary" : "secondary", "download");
    download.disabled = busy;
    download.setAttribute("aria-label", label + " " + version.name);
    return [h("div", "file-card detail-file-header",
      detailVersionHeading(version.name, version.date, version.size, isLatest), download)];
  });
  rows.push(...files.filter((file) => !listed.has(file.key)).map((file) => detailFileCard(trainer, file)));
  const message = historyError ? "暂时无法读取官网的下载列表。" : history ? "官网暂无可下载的独立版本。" : "正在读取下载列表…";
  return h("section", "detail-downloads", rows,
    !rows.length || historyError ? h("p", { class: "muted", role: "status" }, message) : null);
}

function saveVersion(version) {
  return "v" + String(version).padStart(4, "0");
}

async function runSaveOperation(current, command, args = {}, message) {
  if (current.saveBusy) return;
  current.saveBusy = true;
  current.saveError = "";
  if (selection === current && current.tab === "saves") renderDetails();
  try {
    current.saves = await invoke(command, { id: current.trainer.id, ...args });
    if (message) notify(message, "success");
  } catch (error) {
    current.saveError = String(error);
  } finally {
    current.saveBusy = false;
    if (selection === current && current.tab === "saves") renderDetails();
  }
}

function refreshSaves(current) {
  return runSaveOperation(current, "save_status");
}

function savesTab(current) {
  const state = current.saves;
  if (!state) {
    return h("section", "detail-downloads",
      h("p", { class: "muted", role: "status" }, current.saveError || "正在读取存档备份…"),
      current.saveError ? button("重试", () => refreshSaves(current)) : null);
  }
  const config = state.settings;
  const busy = Boolean(current.saveBusy);
  const directory = config?.directory || "请先选择这款游戏的存档目录。";
  const action = (label, run, variant = "secondary", ico = null) => {
    const node = button(label, run, variant, ico);
    node.disabled = busy;
    return node;
  };
  const create = () => {
    const note = h("input", { class: "text-input", type: "text", maxlength: 120,
      placeholder: "备注（可选）", "aria-label": "备份备注" });
    openModal({
      title: "新建存档备份",
      body: note,
      footer: [button("取消", closeModal, "ghost"), button("创建备份", () => {
        closeModal();
        return runSaveOperation(current, "create_save_backup", { note: note.value }, "存档已备份。");
      }, "primary")]
    });
  };
  const restore = async (snapshot) => {
    const version = saveVersion(snapshot.version);
    if (await confirmDialog("恢复 " + version + "？", "请先完全退出游戏。恢复前会为当前存档创建一份保护快照。", "恢复存档", true)) {
      await runSaveOperation(current, "restore_save_backup", { version: snapshot.version }, "已恢复 " + version + "。");
    }
  };
  const auto = config ? toggle(config.autoBackup, "启动游戏与修改器前自动备份",
    (enabled) => runSaveOperation(current, "set_auto_save_backup", { enabled })) : null;
  if (auto) auto.querySelector("input").disabled = busy;
  const gameId = current.trainer.id;
  const kinds = { manual: "手动备份", automatic: "启动前备份", beforeRestore: "恢复前保护" };
  const snapshots = state.snapshots.map(snapshot => {
    const version = saveVersion(snapshot.version);
    return h("div", "file-card save-entry",
      detailVersionHeading(version + (snapshot.note ? " · " + snapshot.note : ""), fmtTime(snapshot.created), fmtBytes(snapshot.bytes)),
      h("div", "row-actions",
        h("span", "tag tag-neutral", kinds[snapshot.kind] || "存档备份"),
        config && state.gameLinked ? action("恢复", () => restore(snapshot)) : null));
  });
  return h("section", { class: "detail-downloads", "aria-label": "存档备份" },
    h("div", "file-card",
      h("strong", null, "存档目录"),
      h("div", "muted save-path", directory),
      h("div", "row-actions",
        action(config ? "更改目录" : "选择目录", () => runSaveOperation(current, "choose_save_directory"), "secondary", "folder"),
        config ? action("新建备份", create, "primary") : null,
        action("打开备份位置", () => invoke("open_save_backups", { id: gameId }), "secondary")),
      config ? h("div", "save-auto-row", h("span", null, "启动游戏 + 修改器前自动备份"), auto) : null),
    config && snapshots.length && !state.gameLinked ? h("div", "panel-assist-banner",
      h("span", null, "关联实际运行的游戏程序后即可恢复存档。"),
      action("关联游戏程序", async () => {
        prefs = await invoke("choose_game_executable", { id: gameId, reset: false });
        await refreshSaves(current);
      })) : null,
    busy || current.saveError ? h("p", { class: "muted", role: "status" }, current.saveError || "正在处理存档…") : null,
    snapshots.length ? snapshots : h("p", "muted", "暂无存档备份。"));
}

function renderDetails() {
  if (!selection) return;
  const { trainer, tab, inline } = selection;
  const file = detailFile(selection);
  const [statusLabel, statusClass] = statusOf(trainer.id);
  const fav = favorites.has(trainer.id);
  const art = cover(trainer);
  const favorite = iconButton("star", "收藏", () => toggleFavorite(trainer), "secondary");
  favorite.title = fav ? "取消收藏" : "收藏";
  favorite.classList.add("drawer-favorite");
  favorite.setAttribute("aria-pressed", String(fav));
  const heroActions = h("div", "drawer-hero-actions",
    favorite,
    iconButton("external", "打开官网原帖", () => invoke("open_source", { id: trainer.id }), "secondary"),
    iconButton("x", inline ? "返回" + pages[view][0] + " (Esc)" : "关闭 (Esc)", () => closeDetails(), "secondary"));
  art.style.position = "relative";
  const titleLabel = labelFor(trainer);
  const ambientSrc = trainer.cover ? resolvedCovers.get(trainer.cover) : null;
  const ambient = ambientSrc ? h("div", { class: "drawer-ambient-glow", "aria-hidden": "true" }, h("img", { src: ambientSrc, alt: "" })) : null;
  const hero = h("div", "drawer-hero", art, heroActions);
  const title = h("div", "drawer-title", h("div", { style: "min-width:0" },
    h("h2", null, titleLabel),
    titleLabel !== trainer.title ? h("p", "drawer-subtitle-en", trainer.title) : null,
    h("div", "badges-row", h("span", "tag " + statusClass, statusLabel),
      trainer.gameVersion ? h("span", "tag tag-neutral", "游戏 " + trainer.gameVersion) : null,
      trainer.updated ? h("span", "tag tag-neutral", "更新 " + trainer.updated) : null,
      (trainer.platforms || []).map((name) => h("span", "tag tag-neutral", name)))),
    h("div", "row-actions", detailActions(selection, file)));
  const optionCount = selection.options?.length || trainer.options;
  const sections = [["options", "功能", optionCount]];
  if (selection.panel && (selection.panel.session || localFiles(trainer.id).length || tab === "panel")) sections.push(["panel", "控制面板"]);
  sections.push(["saves", "存档"], ["files", "下载"]);
  const tabs = h("div", { class: "drawer-tabs", role: "group", "aria-label": "详情内容" }, sections.map(([key, label, count]) => {
    const node = h("button", { class: "drawer-tab" + (tab === key ? " active" : ""), type: "button", "aria-pressed": String(tab === key), "data-detail-tab": key },
      label, count ? h("span", "drawer-tab-count", String(count)) : null);
    node.addEventListener("click", () => setDrawerTab(key));
    return node;
  }));
  const drawer = $("detail-drawer");
  const activeTab = tab === "panel" && selection.panel;
  const scroll = drawer.querySelector(".drawer-body")?.scrollTop ?? 0;
  const body = h("div", "drawer-body");
  if (tab === "options") {
    const options = h("section", { id: "detail-options", "aria-label": "功能与快捷键" });
    renderOptionList(options, selection);
    body.append(options);
  } else {
    body.append(tab === "saves" ? savesTab(selection) : activeTab ? trainerPanelTab(selection, file) : filesTab(selection));
  }
  drawer.classList.toggle("drawer-with-controls", body.firstElementChild?.matches(".trainer-panel") === true);
  const focusedFavorite = drawer.contains(document.activeElement) && document.activeElement.classList.contains("drawer-favorite");
  const focusedTab = drawer.contains(document.activeElement) && document.activeElement.dataset.detailTab;
  const panelFocus = activeTab && drawer.contains(document.activeElement) ? document.activeElement : null;
  const focusedShortcut = panelFocus?.dataset.shortcut;
  const caret = panelFocus instanceof HTMLInputElement ? [panelFocus.selectionStart, panelFocus.selectionEnd] : null;
  drawer.replaceChildren(ambient, hero, title, tabs, body);
  if (focusedFavorite) {
    favorite.focus({ preventScroll: true });
  } else if (focusedTab) {
    tabs.querySelector(`[data-detail-tab="${tab}"]`)?.focus({ preventScroll: true });
  } else if (focusedShortcut) {
    const node = [...body.querySelectorAll("[data-shortcut]")].find((node) => node.dataset.shortcut === focusedShortcut && node.tagName === panelFocus.tagName);
    node?.focus({ preventScroll: true });
    if (node instanceof HTMLInputElement && caret) node.setSelectionRange(...caret);
  }
  body.scrollTop = scroll;
}

/* -------------------------------------------------------------------- init */

$("global-search").oninput = () => {
  $("search-wrap").classList.toggle("has-value", $("global-search").value.length > 0);
  if (view === "library" || (view === "catalog" && catalogFilter !== "all")) {
    render();
  }
};
$("global-search").onkeydown = (event) => {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.repeat) return;
  event.preventDefault();
  void submitSearch();
};
$("search-submit").onclick = submitSearch;
$("search-clear").onclick = clearSearch;
for (const tab of document.querySelectorAll(".nav-item[data-tab]")) tab.onclick = () => switchView(tab.dataset.tab);
$("drawer-backdrop").onclick = (event) => {
  if (event.target === $("drawer-backdrop")) closeDetails();
};
$("modal-backdrop").onclick = (event) => {
  if (event.target === $("modal-backdrop") && !$("modal").querySelector(".modal-close")?.hidden) closeModal();
};
$("theme").onclick = () => setTheme(!document.body.classList.contains("theme-light"));
function openCommandPalette() {
  let activeIdx = 0;
  const input = h("input", {
    class: "cmd-palette-input",
    type: "text",
    placeholder: "输入游戏名称、已下载修改器或系统指令…",
    "aria-label": "快捷指令搜索"
  });
  const listEl = h("div", { class: "cmd-palette-list", role: "listbox" });
  const buildCommands = (q) => {
    const items = [];
    const ownedIds = Object.keys(filesByGame).map(Number);
    for (const id of ownedIds) {
      const trainer = metadata.get(id);
      if (!trainer || !matchesLocalFilter(trainer, q)) continue;
      const runningNow = trainerRunning(id);
      const file = preferredFile(id);
      items.push({
        badge: runningNow ? "运行中" : "已下载",
        badgeClass: "tag-green",
        title: labelFor(trainer),
        sub: runningNow ? "打开控制面板" : "进入详情或立即启动",
        run: () => {
          closeModal();
          if (runningNow) void openDetails(trainer, null, "panel");
          else if (file && /\.exe$/i.test(file.name)) void launchFile(trainer, file);
          else void openDetails(trainer);
        }
      });
    }
    for (const trainer of catalog.trainers) {
      if (filesByGame[trainer.id] || !matchesLocalFilter(trainer, q)) continue;
      items.push({
        badge: "目录",
        badgeClass: "tag-neutral",
        title: labelFor(trainer),
        sub: trainer.title !== labelFor(trainer) ? trainer.title : (trainer.gameVersion || "查看详情"),
        run: () => {
          closeModal();
          void openDetails(trainer);
        }
      });
    }
    const sysActions = [
      ["游戏内悬浮小窗", "置顶半透明迷你控制舱 (" + String(prefs?.options?.overlayShortcut || "Alt+`").replace(/\+`$/, "+~") + ")", openOverlay],
      ["扫描本机已安装游戏", "Steam / Xbox / Epic 自动匹配", () => { switchView("library"); void scanGames(true); }],
      ["检查已下载修改器更新", "批量检测 FLiNG 新版", () => { switchView("library"); void checkUpdates(false); }],
      ["切换明暗主题", "暗色 / 浅色模式互切", () => { setTheme(!document.body.classList.contains("theme-light")); render(); }],
      ["切换点缀色：翡翠脉冲", "高辨识度翠绿游戏风", () => { applyAccent("emerald"); render(); }],
      ["切换点缀色：电光青蓝", "科技冷调蓝光风格", () => { applyAccent("cyber"); render(); }],
      ["切换点缀色：琥珀暗金", "暖调金辉点缀风格", () => { applyAccent("amber"); render(); }],
      ["切换点缀色：极简钛白", "克制纯净无彩色风格", () => { applyAccent("titanium"); render(); }],
      ["打开修改器下载目录", "在资源管理器中查看本地文件", () => invoke("open_downloads")],
      ["前往安全与防误报中心", "配置 Defender 白名单与恢复隔离文件", () => switchView("security")]
    ];
    for (const [title, sub, act] of sysActions) {
      if (q && !normalized(title + " " + sub).includes(normalized(q))) continue;
      items.push({
        badge: "指令",
        badgeClass: "tag-blue",
        title,
        sub,
        run: () => {
          closeModal();
          void act();
        }
      });
    }
    return items.slice(0, 12);
  };
  let currentItems = [];
  const paint = () => {
    currentItems = buildCommands(input.value.trim());
    if (activeIdx >= currentItems.length) activeIdx = 0;
    listEl.replaceChildren(...(currentItems.length
      ? currentItems.map((item, idx) => h("button", {
        class: "cmd-palette-item" + (idx === activeIdx ? " active" : ""),
        type: "button",
        role: "option",
        "aria-selected": String(idx === activeIdx),
        onmouseenter: () => {
          activeIdx = idx;
          for (const [i, node] of [...listEl.children].entries()) node.classList.toggle("active", i === activeIdx);
        },
        onclick: item.run
      },
        h("div", "cmd-palette-item-main",
          h("span", "tag " + item.badgeClass, item.badge),
          h("strong", null, item.title),
          h("span", "cmd-palette-sub", item.sub)),
        h("span", "kbd", "↵")))
      : [h("div", { class: "muted", style: "padding:22px;text-align:center" }, "没有匹配的本地指令，按 Enter 在线搜索「" + input.value.trim() + "」")]));
  };
  input.addEventListener("input", () => {
    activeIdx = 0;
    paint();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (currentItems.length) {
        activeIdx = (activeIdx + 1) % currentItems.length;
        paint();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (currentItems.length) {
        activeIdx = (activeIdx - 1 + currentItems.length) % currentItems.length;
        paint();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (currentItems[activeIdx]) {
        currentItems[activeIdx].run();
      } else if (input.value.trim()) {
        const q = input.value.trim();
        closeModal();
        $("global-search").value = q;
        $("search-wrap").classList.add("has-value");
        void submitSearch();
      }
    }
  });
  paint();
  openModal({
    title: "快捷指令面板",
    sub: "快速启动已下载修改器、检索游戏或执行系统操作",
    body: h("div", "cmd-palette-wrap", input, listEl)
  });
  setTimeout(() => input.focus(), 20);
}

$("btn-overlay").onclick = () => void openOverlay().catch((err) => notify(String(err), "error"));
$("btn-cmd").onclick = openCommandPalette;
$("btn-help").onclick = openHelp;
$("btn-about").onclick = openAbout;
$("btn-notif").onclick = (event) => {
  event.stopPropagation();
  openNotifications();
};
$("btn-collapse").onclick = toggleSidebar;
$("refresh-catalog").onclick = refreshCatalog;
$("app-update").onclick = showAppUpdate;
$("ctx-menu").addEventListener("keydown", (event) => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const items = [...$("ctx-menu").querySelectorAll("button")];
  const step = event.key === "ArrowDown" ? 1 : -1;
  items[(items.indexOf(document.activeElement) + step + items.length) % items.length]?.focus();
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
let appUpdateChecking;

async function checkForAppUpdate(manual = false) {
  if (appUpdateInstalling || (!manual && (appUpdateChecking || document.hidden))) return;
  const status = manual ? showUpdateCheck("检查应用更新") : null;
  appUpdateChecking ??= invoke("check_app_update").finally(() => { appUpdateChecking = null; });
  try {
    appUpdate = await appUpdateChecking;
    const control = $("app-update");
    control.hidden = !appUpdate;
    if (appUpdate) {
      control.title = "更新到 v" + appUpdate.version;
      control.setAttribute("aria-label", control.title);
    }
  } catch (error) {
    console.warn(error);
    if (status?.isConnected && $("modal-backdrop").classList.contains("open")) {
      showUpdateCheckResult("检查应用更新失败", "暂时无法检查应用更新，请稍后重试。");
    }
    return;
  }
  if (manual) {
    if (!status.isConnected || !$("modal-backdrop").classList.contains("open")) return;
    if (!appUpdate) {
      const message = prefs?.version ? "当前版本为 v" + prefs.version + "。" : "当前安装的版本已是最新版。";
      showUpdateCheckResult("已是最新版本", message);
      return;
    }
    closeModal();
    await showAppUpdate();
  } else if (appUpdate && appUpdate.version !== promptedAppUpdateVersion) {
    await showAppUpdate();
  }
}

async function showAppUpdate() {
  if (!appUpdate || appUpdateInstalling || appUpdateChecking || $("modal-backdrop").classList.contains("open")) return;
  const { version, notes } = appUpdate;
  promptedAppUpdateVersion = version;
  appUpdateInstalling = true;
  const control = $("app-update");
  const restoreFocus = document.activeElement === control;
  control.disabled = true;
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
    openModal({
      title: "正在更新 TrainerDock",
      sub: "升级到 v" + version,
      size: "modal-update",
      brand: true,
      dismissible: false,
      body: h("div", "app-update-detail",
        h("div", "app-update-status-row", status, percentage),
        h("div", "app-update-track", bar),
        amount)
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
    control.disabled = false;
    if (restoreFocus) control.focus();
  }
}

document.addEventListener("keydown", (event) => {
  const key = event.key.toLowerCase();
  // Windows also delivers the trainer's shortcut to the foreground WebView.
  if (pendingPanelActions && (event.ctrlKey || event.altKey || event.metaKey || /^F\d+$/.test(event.key))) {
    event.preventDefault();
    return;
  }
  if (event.key === "Tab" && $("modal-backdrop").classList.contains("open")) {
    const modal = $("modal");
    const buttons = [...modal.querySelectorAll("button:not(:disabled):not([hidden]), input:not(:disabled):not([hidden])")];
    const first = buttons[0];
    const last = buttons.at(-1);
    const active = document.activeElement;
    if (active === modal || active === (event.shiftKey ? first : last) || !modal.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
    return;
  }
  if (event.key === "Escape") {
    if ($("modal-backdrop").classList.contains("open")) {
      if (!$("modal").querySelector(".modal-close")?.hidden) closeModal();
    }
    else if ($("ctx-menu").classList.contains("open") || $("notif-popover").classList.contains("open")) {
      if ($("notif-popover").classList.contains("open")) $("btn-notif").focus();
      closeMenu(true);
      closeNotifications();
    } else closeDetails();
  }
  if ((event.ctrlKey || event.metaKey) && key === "k") {
    event.preventDefault();
    $("global-search").focus();
  }
  if ((event.ctrlKey || event.metaKey) && key === "p") {
    event.preventDefault();
    openCommandPalette();
  }
  if (event.ctrlKey && key === "b") {
    event.preventDefault();
    toggleSidebar();
  }
  if (event.ctrlKey && event.shiftKey && key === "l") {
    event.preventDefault();
    setTheme(!document.body.classList.contains("theme-light"));
  }
  if (event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey && /^Digit[1-5]$/.test(event.code)) {
    event.preventDefault();
    switchView(tabOrder[Number(event.code.slice(-1)) - 1]);
  }
  if (event.key === "F1" && !activePanelSession && !selection?.panel?.session) {
    event.preventDefault();
    if (!$("modal-backdrop").classList.contains("open")) openHelp();
  }
  if (event.key === "F5" && !activePanelSession && !selection?.panel?.session && !$("modal-backdrop").classList.contains("open")) {
    event.preventDefault();
    void refreshCatalog();
  }
});

syncChannel?.addEventListener("message", (event) => {
  const msg = event.data;
  if (msg?.type === "pins-updated") {
    try {
      pinnedControls.clear();
      for (const [id, list] of JSON.parse(localStorage.getItem("trainerdock.pinnedControls.v1") || "[]")) {
        if (Number.isSafeInteger(id) && Array.isArray(list)) pinnedControls.set(id, new Set(list));
      }
      if (selection) renderDetails();
    } catch {}
  } else if (msg?.type === "settings-changed") {
    void loadSettings().then(() => { if (selection) renderDetails(); }).catch(console.error);
  } else if (msg?.type === "panel-changed") {
    void refreshActiveSession();
    if (selection) void refreshTrainerPanel(selection);
  } else if (msg?.type === "open-trainer" && Number.isSafeInteger(msg.id)) {
    const trainer = metadata.get(msg.id);
    if (trainer) void openDetails(trainer, null, "panel");
  }
});

if (tauriEvent?.listen) {
  void (async () => {
    let received = false;
    await tauriEvent.listen("overlay:state", ({ payload }) => {
      received = true;
      overlayShown = Boolean(payload.visible);
      syncOverlayEntries();
    });
    const status = await invoke("overlay_status");
    if (!received) overlayShown = status.visible;
    syncOverlayEntries();
  })().catch(console.error);
  void tauriEvent.listen("main:open-overlay-settings", openOverlaySetting);
  void tauriEvent.listen("main:open-trainer", ({ payload }) => {
    if (Number.isSafeInteger(payload)) {
      const trainer = metadata.get(payload);
      if (trainer) void openDetails(trainer, null, "panel");
    }
  });
  void tauriEvent.listen("panel:updated", () => {
    void refreshActiveSession();
    if (selection) void refreshTrainerPanel(selection);
  });
}

let lightTheme = false;
try {
  lightTheme = localStorage.getItem("trainerdock.theme") === "light";
  if (localStorage.getItem("trainerdock.sidebar") === "1") $("app-shell").classList.add("sidebar-collapsed");
} catch {}
syncSidebarButton($("app-shell").classList.contains("sidebar-collapsed"));
applyAccent(currentAccent);
void applyTheme(lightTheme);
for (const preference of [forcedColors, reducedTransparency]) {
  preference.addEventListener("change", () => {
    void applyTheme(document.body.classList.contains("theme-light"));
  });
}

void (async () => {
  await loadSettings().catch((error) => notify(String(error), "error"));
  await refreshLibrary();
  render();
  void loadCatalog();
  void pollRunning();
  void refreshDefender();
  if (Object.keys(filesByGame).length) void checkUpdates(true);
  setTimeout(() => { if (!scanAttempted) void scanGames(false); }, 2500);
})();
setInterval(pollRunning, 6000);
void checkForAppUpdate();
setInterval(checkForAppUpdate, 60 * 60 * 1000);
setInterval(() => {
  const current = selection;
  if (!current?.panel || document.hidden || current.panelRefresh) return;
  const interval = current.tab === "panel" && document.hasFocus() ? 1000 : 6000;
  if (Date.now() - current.lastPanelRead >= interval) void refreshTrainerPanel(current);
}, 1000);

/* ----------------------------------------------------- gamepad navigation */
(() => {
  let lastMove = 0;
  let prevButtons = [];
  const focusables = () => {
    if ($("modal-backdrop").classList.contains("open")) {
      return [...$("modal").querySelectorAll("button:not(:disabled):not([hidden]), input:not(:disabled):not([hidden]), select:not(:disabled)")];
    }
    if (selection) {
      return [...$("detail-drawer").querySelectorAll(".drawer-tab, .trainer-switch:not(:disabled), .trainer-panel button:not(:disabled), .detail-downloads button:not(:disabled), .drawer-title button:not(:disabled)")];
    }
    return [...document.querySelectorAll(".main-area .game-name, .main-area .filter-pill, .main-area .btn:not(:disabled)")];
  };
  setInterval(() => {
    if (document.hidden || typeof navigator.getGamepads !== "function") return;
    const pad = [...navigator.getGamepads()].find(Boolean);
    if (!pad) return;
    const now = Date.now();
    const pressed = (idx) => Boolean(pad.buttons[idx]?.pressed);
    const justPressed = (idx) => pressed(idx) && !prevButtons[idx];
    const dy = (pressed(13) ? 1 : 0) - (pressed(12) ? 1 : 0) || (Math.abs(pad.axes[1] || 0) > 0.55 ? Math.sign(pad.axes[1]) : 0);
    const dx = (pressed(15) ? 1 : 0) - (pressed(14) ? 1 : 0) || (Math.abs(pad.axes[0] || 0) > 0.55 ? Math.sign(pad.axes[0]) : 0);
    if ((dx || dy) && now - lastMove >= 190) {
      lastMove = now;
      const list = focusables();
      if (list.length) {
        const idx = list.indexOf(document.activeElement);
        const step = dy !== 0 ? dy : dx;
        const next = list[(idx + step + list.length) % list.length];
        next?.focus();
      }
    }
    if (justPressed(0) && document.activeElement instanceof HTMLElement) {
      document.activeElement.click();
    }
    if (justPressed(1)) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    }
    if (justPressed(4) || justPressed(5)) {
      const dir = justPressed(5) ? 1 : -1;
      if (selection) {
        const tabs = [...$("detail-drawer").querySelectorAll(".drawer-tab")];
        const cur = tabs.findIndex((t) => t.classList.contains("active"));
        if (tabs.length) tabs[(cur + dir + tabs.length) % tabs.length]?.click();
      } else {
        const cur = tabOrder.indexOf(view);
        switchView(tabOrder[(cur + dir + tabOrder.length) % tabOrder.length]);
      }
    }
    prevButtons = pad.buttons.map((b) => Boolean(b?.pressed));
  }, 90);
})();
