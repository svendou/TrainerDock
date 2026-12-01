"use strict";

const { invoke, Channel } = window.__TAURI__.core;
const $ = (id) => document.getElementById(id);
const pages = {
  catalog: "发现",
  library: "本地游戏库",
  updates: "可更新",
  downloads: "下载",
  settings: "设置"
};
const storageKey = "trainerdock.library.v1";
const metadata = new Map();
const favorites = new Set();
const coverCache = new Map();
const matches = new Map();
const updates = new Map();
const transfers = new Map();
let filesByGame = {};
let catalog = { trainers: [], page: 1, hasNext: false, loading: false };
let localGames = [];
let localError = "";
let scanSummary = "";
let view = "catalog";
let catalogFilter = "all";
let libraryFilter = "all";
let prefs = null;
let selection = null;
let drawerTrigger = null;
let searchSequence = 0;
let searchTimer;
let scanning;
let checking;
let scanAttempted = false;

try {
  for (const entry of JSON.parse(localStorage.getItem(storageKey) || "[]")) {
    if (!Number.isSafeInteger(entry.trainer?.id)) continue;
    metadata.set(entry.trainer.id, entry.trainer);
    if (entry.favorite) favorites.add(entry.trainer.id);
  }
} catch {
  // A damaged cache can be rebuilt from downloaded files and the catalog.
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label, action, variant = "secondary") {
  const node = el("button", "btn btn-" + variant + " btn-sm", label);
  node.type = "button";
  node.addEventListener("click", () => Promise.resolve().then(action).catch(error => notify(String(error), "error")));
  return node;
}

function notify(message, type = "info") {
  const toast = el("div", "toast " + type, message);
  $("toast-container").replaceChildren(toast);
  setTimeout(() => toast.remove(), 5000);
}

function saveMetadata() {
  const ids = new Set([...favorites, ...Object.keys(filesByGame).map(Number)]);
  const records = [...ids].filter(id => metadata.has(id)).map(id => ({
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

async function loadCatalog(page = 1) {
  const sequence = ++searchSequence;
  catalog = { trainers: [], page, hasNext: false, loading: true };
  $("titlebar-sync-time").textContent = "正在读取";
  render();
  try {
    const query = searchTerms($("global-search").value.trim());
    const result = await invoke("search", { query, page });
    if (sequence !== searchSequence) return;
    catalog = { ...result, page, loading: false };
    for (const trainer of result.trainers) metadata.set(trainer.id, trainer);
    $("titlebar-sync-time").textContent = "已连接";
  } catch (error) {
    if (sequence !== searchSequence) return;
    catalog = { ...catalog, loading: false, error: String(error) };
    $("titlebar-sync-time").textContent = "连接失败";
  }
  if (view === "catalog") render();
}

async function refreshLibrary() {
  try {
    filesByGame = await invoke("local_library");
    localError = "";
  } catch (error) {
    localError = String(error);
    return;
  }
  for (const id of updates.keys()) if (!filesByGame[id]) updates.delete(id);
  for (const id of Object.keys(filesByGame).map(Number)) {
    if (!metadata.has(id)) {
      // A previous install can still be managed offline from its actual filename.
      metadata.set(id, { id, title: filesByGame[id][0].name, unresolved: true });
    }
  }
}

function switchView(next) {
  if (!pages[next]) return;
  view = next;
  closeDetails(false);
  render();
  if (next === "library" && !scanAttempted) void scanGames();
  if (next === "updates" && !checking && !updates.size) void checkUpdates();
}

function render() {
  for (const tab of document.querySelectorAll(".nav-item")) {
    const active = tab.dataset.tab === view;
    tab.classList.toggle("active", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  $("badge-catalog").textContent = catalog.trainers.length || "";
  $("badge-matched").textContent = new Set([...matches.keys(), ...Object.keys(filesByGame).map(Number)]).size || "";
  $("badge-updates").textContent = updates.size || "";
  $("badge-downloads").textContent = [...transfers.values()].filter(task => task.status === "active").length || "";
  $("status-library").textContent = "已下载 " + Object.keys(filesByGame).length + " · 可更新 " + updates.size;
  $("main-content").replaceChildren({
    catalog: renderCatalog,
    library: renderLibrary,
    updates: renderLibrary,
    downloads: renderDownloads,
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

function empty(message, retry) {
  const box = el("div", "empty-state", message);
  if (retry) box.append(el("br"), button("重试", retry));
  return box;
}

function filters(options, selected, set) {
  const toolbar = el("div", "toolbar");
  const group = el("div", "pill-group");
  for (const [key, label] of options) {
    const control = button(label, () => set(key));
    control.className = "filter-pill" + (key === selected ? " active" : "");
    control.setAttribute("aria-pressed", String(key === selected));
    group.append(control);
  }
  toolbar.append(group);
  return toolbar;
}

function showCover(trainer, wrap) {
  if (!trainer.cover) return;
  const src = trainer.cover;
  if (!coverCache.has(src)) {
    coverCache.set(src, invoke("cover_image", { url: src }).catch(() => null));
  }
  void coverCache.get(src).then(data => {
    if (!data || !wrap.isConnected) return;
    const image = el("img", "trainer-cover");
    image.alt = "";
    image.src = data;
    wrap.replaceChildren(image);
    wrap.className = "";
  });
}

function trainerName(trainer) {
  const title = button(labelFor(trainer), () => openDetails(trainer, title));
  title.className = "game-name";
  return title;
}

function renderCatalog() {
  const section = el("section");
  section.append(heading(pages.catalog, "FLiNG 最近更新的修改器"));
  section.append(filters([["all", "全部"], ["favorites", "收藏"]], catalogFilter, key => {
    catalogFilter = key;
    render();
  }));
  if (catalogFilter === "all" && catalog.loading) {
    section.append(empty("正在读取 FLiNG 目录…"));
    return section;
  }
  if (catalogFilter === "all" && catalog.error) {
    section.append(empty(catalog.error, () => loadCatalog(catalog.page)));
    return section;
  }
  const trainers = catalogFilter === "favorites"
    ? [...favorites].map(id => metadata.get(id)).filter(Boolean)
    : catalog.trainers;
  if (!trainers.length) {
    section.append(empty(catalogFilter === "favorites" ? "还没有收藏的修改器。" : "没有找到修改器。"));
    return section;
  }
  const grid = el("div", "cards-grid");
  for (const trainer of trainers) {
    const card = el("article", "trainer-card");
    const cover = el("div", "cover-fallback", labelFor(trainer).slice(0, 2));
    const header = el("div", "card-titles");
    header.append(trainerName(trainer));
    if (labelFor(trainer) !== trainer.title) header.append(el("p", "card-title-en", trainer.title));
    const info = el("div", "card-meta");
    info.append(el("span", null, trainer.gameVersion || "版本见详情"), el("span", null, trainer.updated || ""));
    const controls = el("div", "card-actions");
    const star = button(favorites.has(trainer.id) ? "★" : "☆", () => {
      if (favorites.has(trainer.id)) favorites.delete(trainer.id);
      else favorites.add(trainer.id);
      saveMetadata();
      render();
    });
    star.setAttribute("aria-label", favorites.has(trainer.id) ? "取消收藏" : "收藏");
    controls.append(star);
    if (filesByGame[trainer.id]) {
      controls.append(el("span", "tag tag-green", "已下载"));
    } else {
      const download = button("下载", () => downloadTrainer(trainer), "primary");
      download.disabled = transfers.get(trainer.id)?.status === "active";
      controls.append(download);
    }
    card.append(cover, header, info, controls);
    grid.append(card);
    showCover(trainer, cover);
  }
  section.append(grid);
  if (catalogFilter === "all" && (catalog.page > 1 || catalog.hasNext)) {
    const controls = el("div", "page-controls");
    const previous = button("上一页", () => loadCatalog(catalog.page - 1));
    const next = button("下一页", () => loadCatalog(catalog.page + 1));
    previous.disabled = catalog.page === 1;
    next.disabled = !catalog.hasNext;
    controls.append(previous, el("span", "muted", "第 " + catalog.page + " 页"), next);
    section.append(controls);
  }
  return section;
}

async function scanGames() {
  if (scanning) return scanning;
  scanAttempted = true;
  scanning = (async () => {
    scanSummary = "正在读取本机游戏平台清单…";
    render();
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
          const known = [...metadata.values()].find(trainer => !trainer.unresolved && normalized(trainer.title) === title);
          try {
            const result = known ? [known] : (await invoke("search", { query: game.title, page: 1 })).trainers;
            const match = result.find(trainer => normalized(trainer.title) === title);
            if (!match) continue;
            metadata.set(match.id, match);
            matches.set(match.id, game);
          } catch {
            failed++;
          }
        }
      }));
      scanSummary = "发现 " + localGames.length + " 款本机游戏，匹配 " + matches.size + " 款修改器";
      if (failed) scanSummary += "，" + failed + " 款暂时无法查询";
    } catch (error) {
      scanSummary = String(error);
    }
  })();
  render();
  await scanning;
  scanning = null;
  render();
}

async function checkUpdates() {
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
          const latest = data.versions[0];
          if (latest && !latest.downloaded) updates.set(id, latest);
          else updates.delete(id);
        } catch {
          failed++;
        }
      }
    }));
    saveMetadata();
    if (failed) notify(failed + " 款修改器暂时无法检查更新。", "error");
  })();
  render();
  await checking;
  checking = null;
  render();
}

function fileArgs(id, file) {
  return { id, key: file.key, rootId: file.rootId };
}

function launchButton(id, file) {
  const runnable = /\.exe$/i.test(file.name);
  return button(runnable ? "启动修改器" : "打开文件位置", async () => {
    await invoke(runnable ? "launch_trainer" : "show_local_file", fileArgs(id, file));
    if (runnable) notify("已启动修改器。", "success");
  }, runnable ? "success" : "secondary");
}

function renderLibrary() {
  const section = el("section");
  const isUpdates = view === "updates";
  const action = button(isUpdates ? "检查更新" : "扫描本机游戏", isUpdates ? checkUpdates : scanGames, "primary");
  action.disabled = Boolean(isUpdates ? checking : scanning);
  section.append(heading(pages[view], isUpdates
    ? checking ? "正在比对官网版本…" : "已下载修改器的版本更新"
    : scanSummary || "已下载的修改器与已匹配的本机游戏", action));
  if (!isUpdates) {
    section.append(filters([["all", "全部"], ["owned", "已下载"], ["missing", "待下载"]], libraryFilter, key => {
      libraryFilter = key;
      render();
    }));
  }
  if (localError) section.append(empty(localError, async () => { await refreshLibrary(); render(); }));
  const ids = isUpdates ? [...updates.keys()] : [...new Set([...Object.keys(filesByGame).map(Number), ...matches.keys()])];
  const visible = ids.filter(id => isUpdates || libraryFilter === "all" || Boolean(filesByGame[id]) === (libraryFilter === "owned"));
  if (!visible.length) {
    section.append(empty(isUpdates
      ? checking ? "正在检查…" : "当前没有可更新的修改器。"
      : scanning ? "正在匹配本机游戏…" : "这里会显示已下载的修改器和匹配到的本机游戏。"));
    return section;
  }
  const panel = el("div", "panel-box");
  const table = el("table", "data-table");
  const columnRow = el("tr");
  for (const label of ["游戏", "本机版本 / 文件", "状态", "操作"]) columnRow.append(el("th", null, label));
  const head = el("thead");
  head.append(columnRow);
  const body = el("tbody");
  for (const id of visible) {
    const trainer = metadata.get(id);
    if (!trainer) continue;
    const file = filesByGame[id]?.[0];
    const game = matches.get(id);
    const latest = updates.get(id);
    const row = el("tr");
    const name = el("td");
    name.append(trainerName(trainer));
    if (game) name.append(el("div", "muted", game.platform + (game.version ? " · " + game.version : "")));
    const version = el("td", "muted", file?.name || "—");
    if (latest && isUpdates) version.append(el("div", null, "官网 " + latest.name));
    const state = el("td");
    state.append(el("span", "tag " + (latest ? "tag-amber" : file ? "tag-green" : "tag-neutral"), latest ? "有新版" : file ? "已下载" : "待下载"));
    const cell = el("td");
    const controls = el("div", "row-actions");
    if (file) {
      const single = filesByGame[id].length === 1;
      controls.append(single ? launchButton(id, file) : button("选择版本", () => openDetails(trainer), "success"));
    }
    if (!file || latest) controls.append(button(latest ? "更新" : "下载", () => downloadTrainer(trainer, latest?.key), latest ? "warn" : "primary"));
    cell.append(controls);
    row.append(name, version, state, cell);
    body.append(row);
  }
  table.append(head, body);
  panel.append(table);
  section.append(panel);
  return section;
}

async function downloadTrainer(trainer, key = null) {
  if (transfers.get(trainer.id)?.status === "active") return;
  const task = { trainer, key, status: "active", bytes: 0, total: null };
  transfers.set(trainer.id, task);
  const progress = new Channel();
  progress.onmessage = ({ bytes, total }) => {
    task.bytes = bytes;
    task.total = total;
    if (view === "downloads") render();
  };
  render();
  try {
    await invoke("download_version", { id: trainer.id, key, progress });
    task.status = "done";
    await refreshLibrary();
    if (updates.get(trainer.id)?.key === key || key === null) updates.delete(trainer.id);
    saveMetadata();
    notify("已下载 " + labelFor(trainer), "success");
    if (selection?.trainer.id === trainer.id) await loadDetails(selection);
  } catch (error) {
    task.status = "failed";
    task.error = String(error);
    notify(task.error, "error");
  } finally {
    render();
  }
}

function renderDownloads() {
  const section = el("section");
  section.append(heading(pages.downloads, "查看下载进度和已保存的文件", button("打开下载目录", () => invoke("open_downloads"))));
  if (!transfers.size) section.append(empty("当前没有下载任务。"));
  for (const task of [...transfers.values()].reverse()) {
    const panel = el("section", "panel-box");
    const row = el("div", "setting-row");
    const state = task.status === "failed" ? task.error : task.status === "done" ? "已保存" : task.total
      ? Math.min(100, Math.round(task.bytes / task.total * 100)) + "%"
      : task.bytes ? (task.bytes / 1048576).toFixed(1) + " MB" : "正在连接…";
    row.append(el("strong", null, labelFor(task.trainer)), el("span", "muted", state));
    if (task.status === "failed") row.append(button("重试", () => downloadTrainer(task.trainer, task.key)));
    panel.append(row);
    section.append(panel);
  }
  return section;
}

function settingsRow(title, description, ...controls) {
  const row = el("div", "setting-row");
  const label = el("div", "setting-info");
  label.append(el("h3", null, title));
  if (description) label.append(el("p", "muted", description));
  row.append(label, ...controls);
  return row;
}

async function loadSettings() {
  prefs = await invoke("get_settings");
  if (view === "settings") render();
}

function renderSettings() {
  const section = el("section");
  section.append(heading(pages.settings));
  if (!prefs) {
    section.append(empty("正在读取设置…", loadSettings));
    return section;
  }
  const panel = el("div", "panel-box");
  const mode = el("select", "select-ctrl");
  mode.setAttribute("aria-label", "代理模式");
  for (const [value, label] of [["system", "系统代理"], ["direct", "直连"], ["custom", "手动代理"]]) {
    const option = el("option", null, label);
    option.value = value;
    mode.append(option);
  }
  mode.value = prefs.proxyMode;
  const address = el("input", "text-input");
  address.type = "text";
  address.value = prefs.proxyAddress;
  address.placeholder = "http://127.0.0.1:7890";
  address.setAttribute("aria-label", "代理地址");
  address.hidden = mode.value !== "custom";
  mode.onchange = () => { address.hidden = mode.value !== "custom"; };
  const proxy = () => ({ proxyMode: mode.value, proxyAddress: address.value });
  const startup = el("input");
  startup.type = "checkbox";
  startup.checked = prefs.autoStart;
  startup.setAttribute("aria-label", "开机启动");
  startup.onchange = async () => {
    try {
      await invoke("set_startup", { enabled: startup.checked });
      prefs.autoStart = startup.checked;
    } catch (error) {
      startup.checked = prefs.autoStart;
      notify(String(error), "error");
    }
  };
  panel.append(
    settingsRow("开机启动", "登录 Windows 时打开 TrainerDock。", startup),
    settingsRow("下载目录", prefs.downloadDirectory, button("选择目录", async () => {
      prefs = await invoke("choose_directory", { reset: false });
      await refreshLibrary();
      render();
    }), button("恢复默认", async () => {
      prefs = await invoke("choose_directory", { reset: true });
      await refreshLibrary();
      render();
    })),
    settingsRow("代理", "用于连接 FLiNG 官网。", mode, address,
      button("测试连接", async () => {
        await invoke("test_connection", proxy());
        notify("可以连接 FLiNG。", "success");
      }),
      button("保存代理", async () => {
        await invoke("save_settings", proxy());
        await loadSettings();
        notify("已保存代理设置。", "success");
      }, "primary"))
  );
  section.append(panel);
  return section;
}

async function openDetails(trainer, trigger) {
  selection = { trainer, data: null };
  drawerTrigger = trigger || document.activeElement;
  $("drawer-backdrop").classList.add("open");
  renderDetails();
  $("detail-drawer").focus();
  await loadDetails(selection);
}

async function loadDetails(current) {
  try {
    const data = await invoke("details", { id: current.trainer.id });
    metadata.set(data.trainer.id, data.trainer);
    if (selection !== current) return;
    current.data = data;
    current.trainer = data.trainer;
    if (data.hasDownloads && data.versions[0] && !data.versions[0].downloaded) updates.set(data.trainer.id, data.versions[0]);
    if (data.versions[0]?.downloaded) updates.delete(data.trainer.id);
    saveMetadata();
    render();
  } catch (error) {
    current.error = String(error);
  }
  if (selection === current) renderDetails();
}

function closeDetails(restoreFocus = true) {
  if (!selection) return;
  selection = null;
  $("drawer-backdrop").classList.remove("open");
  if (restoreFocus && drawerTrigger?.isConnected) drawerTrigger.focus();
}

function renderDetails() {
  const { trainer, data, error } = selection;
  const header = el("div", "drawer-header");
  header.append(el("h2", null, labelFor(trainer)), button("关闭", () => closeDetails()));
  const body = el("div", "drawer-body");
  const cover = el("div", "cover-fallback", labelFor(trainer).slice(0, 2));
  body.append(cover);
  body.append(el("p", "hero-sub", [trainer.title, trainer.gameVersion, trainer.updated].filter(Boolean).join(" · ")));
  body.append(button("打开官网原帖", () => invoke("open_source", { id: trainer.id })));
  const local = filesByGame[trainer.id] || [];
  if (local.length) body.append(el("h3", null, "本地文件"));
  for (const file of local) {
    const row = el("div", "version-row");
    const info = el("div");
    const hash = el("div", "mono muted file-hash");
    info.append(el("strong", null, file.name), hash);
    const controls = el("div", "row-actions");
    controls.append(launchButton(trainer.id, file),
      button("打开位置", () => invoke("show_local_file", fileArgs(trainer.id, file))),
      button("SHA-256", async () => {
        hash.textContent = await invoke("local_sha256", fileArgs(trainer.id, file));
      }),
      button("删除", async () => {
        if (!window.confirm("删除本机保存的 " + file.name + "？")) return;
        await invoke("remove_local_file", fileArgs(trainer.id, file));
        await refreshLibrary();
        render();
        if (selection?.trainer.id === trainer.id) await loadDetails(selection);
      }, "danger"));
    row.append(info, controls);
    body.append(row);
  }
  if (!data) body.append(empty(error || "正在读取版本…"));
  if (data) {
    body.append(el("h3", null, "官网下载"));
    if (!data.versions.length) body.append(el("p", "muted", "没有找到独立版。"));
    for (const version of data.versions) {
      const row = el("div", "version-row");
      const info = el("div");
      info.append(el("strong", null, version.name), el("p", "muted", [version.date, version.size].filter(Boolean).join(" · ")));
      row.append(info, version.downloaded ? el("span", "tag tag-green", "已下载")
        : button("下载", () => downloadTrainer(trainer, version.key), "primary"));
      body.append(row);
    }
    if (data.hasAuto) body.append(button("在官网查看自动更新版", () => invoke("open_source", { id: trainer.id })));
  }
  $("detail-drawer").replaceChildren(header, body);
  cover.classList.add("drawer-cover");
  showCover(trainer, cover);
}

$("btn-sync-site").onclick = () => {
  switchView("catalog");
  void loadCatalog();
};
$("global-search").oninput = () => {
  clearTimeout(searchTimer);
  searchSequence++;
  catalogFilter = "all";
  if (view !== "catalog") switchView("catalog");
  searchTimer = setTimeout(() => void loadCatalog(), 320);
};
for (const tab of document.querySelectorAll(".nav-item")) tab.onclick = () => switchView(tab.dataset.tab);
$("official").onclick = event => {
  event.preventDefault();
  void invoke("open_home").catch(error => notify(String(error), "error"));
};
$("drawer-backdrop").onclick = event => {
  if (event.target === $("drawer-backdrop")) closeDetails();
};
$("theme").onclick = () => {
  const light = document.body.classList.toggle("theme-light");
  try { localStorage.setItem("trainerdock.theme", light ? "light" : "dark"); } catch {}
};
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeDetails();
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    $("global-search").focus();
  }
});
try {
  document.body.classList.toggle("theme-light", localStorage.getItem("trainerdock.theme") === "light");
} catch {}
void refreshLibrary().then(render);
void loadSettings().catch(error => notify(String(error), "error"));
void loadCatalog();
