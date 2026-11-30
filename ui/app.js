"use strict";

const invoke = window.__TAURI__.core.invoke;
const byId = (id) => document.getElementById(id);
const storageKey = "trainerdock.library.v1";
let library = new Map();
try {
  const saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
  library = new Map(saved.map((entry) => [entry.trainer.id, entry]));
} catch {
  // A damaged or unavailable local cache starts with an empty library.
}

let view = "discover";
let discovery = { query: "", page: 1, trainers: [], hasNext: false, loading: false, error: "" };
let searchRequest = 0;
let detailRequest = 0;
let selection = null;
let downloading = null;
let checking = false;
let noticeTimer;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label, className, handler) {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", handler);
  return node;
}

function announce(message) {
  clearTimeout(noticeTimer);
  byId("notice").textContent = message;
  noticeTimer = setTimeout(() => { byId("notice").textContent = ""; }, 6500);
}

function saveLibrary() {
  try {
    localStorage.setItem(storageKey, JSON.stringify([...library.values()]));
  } catch {
    announce("无法保存我的库，本次更改仅在当前窗口有效。");
  }
  byId("library-count").textContent = library.size || "";
}

function remember(trainer, changes) {
  const entry = { ...library.get(trainer.id), trainer, ...changes };
  if (entry.favorite || entry.downloaded) library.set(trainer.id, entry);
  else library.delete(trainer.id);
  saveLibrary();
}

function renderList() {
  const isLibrary = view === "library";
  const trainers = isLibrary ? [...library.values()].map((entry) => entry.trainer) : discovery.trainers;
  const list = byId("trainer-list");
  byId("view-heading").textContent = isLibrary ? "我的库" : discovery.query ? "搜索结果" : "最近更新";
  byId("results-status").textContent = isLibrary && checking
    ? "正在检查更新…"
    : !isLibrary && discovery.loading ? "正在加载…" : "";
  byId("pagination").hidden = isLibrary || discovery.loading || Boolean(discovery.error)
    || (discovery.page === 1 && !discovery.hasNext);
  byId("page-number").textContent = "第 " + discovery.page + " 页";
  byId("previous").disabled = discovery.page === 1;
  byId("next").disabled = !discovery.hasNext;
  list.replaceChildren();

  if (discovery.error && !isLibrary) {
    const error = el("div", "empty");
    error.append(el("p", "", discovery.error));
    error.append(button("重试", "retry", () => runSearch(discovery.query, discovery.page)));
    list.append(error);
    return;
  }
  if (!trainers.length) {
    const message = isLibrary ? "收藏的游戏和已下载的修改器会显示在这里。"
      : discovery.loading ? "正在读取 FLiNG 目录…" : "没有找到修改器。试试英文游戏名或缩短关键词。";
    list.append(el("p", "empty", message));
    return;
  }
  for (const trainer of trainers) {
    const entry = library.get(trainer.id);
    const label = entry?.update ? "有新版"
      : entry?.downloaded ? "已下载" : entry?.favorite ? "已收藏" : "";
    const subtitle = [
      trainer.gameVersion, trainer.updated, isLibrary ? "" : trainer.platforms.join(" / ")
    ].filter(Boolean).join("　");
    const row = button("", "game", () => selectTrainer(trainer));
    row.setAttribute("aria-pressed", selection?.trainer.id === trainer.id);
    row.append(el("span", "game-title", trainer.title));
    if (subtitle) row.append(el("span", "game-info", subtitle));
    if (label) row.append(el("span", entry.update ? "game-info update" : "game-info", label));
    list.append(row);
  }
}

async function runSearch(query, page) {
  const request = ++searchRequest;
  discovery = { query, page, trainers: [], hasNext: false, loading: true, error: "" };
  renderList();
  try {
    const result = await invoke("search", { query, page });
    if (request !== searchRequest) return;
    discovery = { ...discovery, ...result };
  } catch (error) {
    if (request !== searchRequest) return;
    discovery.error = String(error);
  }
  if (request !== searchRequest) return;
  discovery.loading = false;
  renderList();
}

function closeDetails() {
  detailRequest++;
  selection = null;
  renderDetails();
  renderList();
}

function switchView(next) {
  if (view === next) return;
  view = next;
  for (const [name, id] of [["discover", "discover-nav"], ["library", "library-nav"]]) {
    if (view === name) byId(id).setAttribute("aria-current", "page");
    else byId(id).removeAttribute("aria-current");
  }
  byId("search").hidden = view === "library";
  byId("library-tools").hidden = view === "discover";
  closeDetails();
}

function updateAvailable(result) {
  return result.hasDownloads && Boolean(result.versions[0] && !result.versions[0].downloaded);
}

function refreshEntry(result) {
  const entry = library.get(result.trainer.id);
  if (entry || result.hasDownloads) {
    remember(result.trainer, { downloaded: result.hasDownloads, update: updateAvailable(result) });
  }
}

async function selectTrainer(trainer) {
  const request = ++detailRequest;
  selection = { trainer };
  renderList();
  renderDetails();
  try {
    const details = await invoke("details", { id: trainer.id });
    if (request !== detailRequest) return;
    selection = details;
    refreshEntry(details);
  } catch (error) {
    if (request !== detailRequest) return;
    selection.error = String(error);
  }
  renderList();
  renderDetails();
}

async function doAction(command, args) {
  try {
    await invoke(command, args);
  } catch (error) {
    announce(String(error));
  }
}

async function saveVersion(trainer, version) {
  if (downloading || checking) return;
  downloading = { id: trainer.id, key: version.key };
  renderDetails();
  try {
    await invoke("download_version", { id: trainer.id, key: version.key });
    remember(trainer, { downloaded: true, update: selection?.trainer.id === trainer.id
      ? selection.versions?.[0]?.key !== version.key && !selection.versions?.[0]?.downloaded
      : library.get(trainer.id)?.update });
    if (selection?.trainer.id === trainer.id) {
      const current = selection.versions?.find((candidate) => candidate.key === version.key);
      if (current) current.downloaded = true;
      selection.hasDownloads = true;
    }
    announce("下载完成，文件已保存到下载目录。");
  } catch (error) {
    announce(String(error));
  } finally {
    downloading = null;
    renderDetails();
    renderList();
  }
}

function versionRow(trainer, version, latest) {
  const row = el("div", latest ? "version latest" : "version");
  const content = el("div");
  content.append(el("strong", "", version.name));
  const info = [latest ? "最新独立版" : "", version.date, version.size].filter(Boolean).join("　");
  if (info) content.append(el("p", "", info));
  const isDownloading = downloading?.id === trainer.id && downloading?.key === version.key;
  const action = version.downloaded
    ? button("已下载", "", () => doAction("open_downloads", { id: trainer.id }))
    : button(isDownloading ? "下载中…" : "下载", latest ? "primary" : "", () => saveVersion(trainer, version));
  action.disabled = !version.downloaded && Boolean(downloading || checking);
  row.append(content, action);
  return row;
}

function renderDetails() {
  const panel = byId("details");
  const historyOpen = panel.querySelector("details")?.open;
  panel.hidden = !selection;
  panel.replaceChildren();
  if (!selection) return;
  const { trainer, versions, hasAuto, hasDownloads, error } = selection;
  const top = el("div", "detail-header");
  const title = el("div", "detail-title");
  const close = button("×", "close", closeDetails);
  close.setAttribute("aria-label", "关闭详情");
  title.append(el("h2", "", trainer.title), close);
  top.append(title);
  const meta = [
    trainer.gameVersion && "游戏版本 " + trainer.gameVersion,
    trainer.platforms.join(" / "), trainer.options && trainer.options + " 项功能",
    trainer.updated && "更新于 " + trainer.updated
  ].filter(Boolean);
  if (meta.length) top.append(el("p", "detail-meta", meta.join("　")));
  const actions = el("div", "actions");
  const favorite = Boolean(library.get(trainer.id)?.favorite);
  const mark = button(favorite ? "已收藏" : "收藏", "", () => {
    remember(trainer, { favorite: !favorite });
    renderDetails();
    renderList();
    byId("favorite")?.focus();
  });
  mark.id = "favorite";
  mark.setAttribute("aria-pressed", favorite);
  actions.append(mark, button("打开来源", "", () => doAction("open_source", { id: trainer.id })));
  if (hasDownloads) actions.append(button("打开下载目录", "", () => doAction("open_downloads", { id: trainer.id })));
  top.append(actions);
  panel.append(top);

  const body = el("div", "detail-body");
  if (error) {
    body.append(el("p", "hint", error), button("重试", "retry", () => selectTrainer(trainer)));
  } else if (!versions) {
    body.append(el("p", "hint", "正在读取版本列表…"));
  } else {
    body.append(el("h3", "", "独立版本"));
    if (!versions.length) {
      body.append(el("p", "hint", "未找到可直接下载的独立版，请查看来源页面。"));
    } else {
      body.append(versionRow(trainer, versions[0], true));
      if (versions.length > 1) {
        const history = el("details", "history");
        history.open = Boolean(historyOpen);
        history.append(el("summary", "", "历史版本（" + (versions.length - 1) + "）"));
        for (const version of versions.slice(1)) history.append(versionRow(trainer, version, false));
        body.append(history);
      }
    }
    if (hasAuto) body.append(el("p", "hint", "FLiNG 自动更新版也可在来源页面获取。"));
  }
  panel.append(body);
}

async function checkUpdates() {
  if (checking) return;
  if (downloading) {
    announce('下载完成后可以检查更新。');
    return;
  }
  const ids = [...library.keys()];
  if (!ids.length) {
    announce("先收藏游戏或下载修改器。");
    return;
  }
  checking = true;
  byId("check-updates").disabled = true;
  renderList();
  renderDetails();
  let updates = 0;
  let failed = 0;
  for (const id of ids) {
    try {
      const result = await invoke("details", { id });
      refreshEntry(result);
      if (selection?.trainer.id === id && selection.versions && !downloading) {
        selection = result;
        renderDetails();
      }
      if (updateAvailable(result)) updates++;
    } catch {
      failed++;
    }
    if (id !== ids.at(-1)) await new Promise((resolve) => setTimeout(resolve, 400));
  }
  checking = false;
  byId("check-updates").disabled = false;
  renderList();
  renderDetails();
  const result = updates ? "发现 " + updates + " 个游戏有新版。" : "已下载的修改器未发现新版。";
  announce(failed ? "有 " + failed + " 个条目未能检查。" + (failed === ids.length ? "" : result) : result);
}

byId("discover-nav").addEventListener("click", () => switchView("discover"));
byId("library-nav").addEventListener("click", () => switchView("library"));
byId("search").addEventListener("submit", (event) => {
  event.preventDefault();
  closeDetails();
  runSearch(byId("query").value.trim(), 1);
});
byId("previous").addEventListener("click", () => runSearch(discovery.query, discovery.page - 1));
byId("next").addEventListener("click", () => runSearch(discovery.query, discovery.page + 1));
byId("check-updates").addEventListener("click", checkUpdates);
byId("download-folder").addEventListener("click", () => doAction("open_downloads", { id: null }));
byId("library-count").textContent = library.size || "";
runSearch("", 1);
