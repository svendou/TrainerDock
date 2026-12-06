"use strict";

const { invoke } = window.__TAURI__.core;
const tauriEvent = window.__TAURI__.event;
const $ = (id) => document.getElementById(id);

const syncChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("trainerdock.sync") : null;

const titleIndex = new Map();
const strippedTitleIndex = new Map();
const translatedOptions = new Map();
const metadata = new Map();
const pinnedControls = new Map();
const trainerPresets = new Map();
const recentPlayed = new Map();
const drafts = new Map();
const pendingFields = new Set();
const panelActions = createPanelFeedback(syncChannel, ({ id, instanceId, field, checked }) => {
  if (activeSession?.id !== id || activeSession.instanceId !== instanceId) return;
  const row = nativeControls.find((item) => JSON.stringify([item.key, item.label]) === field);
  if (row && row.checked !== checked) {
    row.checked = checked;
    render();
  }
});

let prefs = null;
const materialQueries = [matchMedia("(forced-colors: active)"), matchMedia("(prefers-reduced-transparency: reduce)")];
let acrylicRequested = false;
let materialRevision = 0;
let coverLightUrl = null;
let filesByGame = {};
let activeSession = null;
let panelInfo = null;
let nativeControls = [];
let controlsUnavailable = false;
let collapsed = true;
let overlayVisible = false;
let stateRevision = 0;
let sharedStorageDirty = true;
let pinnedOpen = false;
const filterKey = "trainerdock.overlayFilter.";
let filterMode = "all";
let searchQuery = "";
let kbIndex = -1;
let hoverTimer = null;
let leaveTimer = null;
let closeRequest = 0;
let closing = false;
let manualClose = false;
let nativeShape = null;
let lastHeight = 0;
let hoverBlockedUntil = 0;
let refreshPromise = null;
let refreshAgain = false;
let libraryReadAt = 0;
let presetBusy = false;
let pollTimer = null;
let toastTimer = null;
let lastRenderSig = "";
let translatedTrainerId = 0;

function normalized(title) {
  return String(title || "").normalize("NFKC").toLowerCase().replace(/[™®©]/g, "").replace(/[^\p{Letter}\p{Number}]/gu, "");
}

function stripEdition(norm) {
  return norm.replace(/(directorscut|thecompleteedition|completeedition|ultimateedition|deluxeedition|gameoftheyearedition|gotyedition|specialedition|anniversaryedition|definitiveedition|remastered|intergrade|scholarofthefirstsin|stayhuman)+$/g, "") || norm;
}

for (const [english, chinese, siteTitle = english] of (typeof gameTitles !== "undefined" ? gameTitles : [])) {
  for (const name of [english, siteTitle]) {
    const key = normalized(name);
    if (!titleIndex.has(key)) titleIndex.set(key, chinese);
    const stripped = stripEdition(key);
    if (stripped && !strippedTitleIndex.has(stripped)) strippedTitleIndex.set(stripped, chinese);
  }
}
for (const [english, chinese] of (typeof aliases !== "undefined" ? aliases : [])) {
  const key = normalized(english);
  titleIndex.set(key, chinese);
  strippedTitleIndex.set(stripEdition(key), chinese);
}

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

function reloadSharedStorage() {
  try {
    const accent = localStorage.getItem("trainerdock.accent") || "titanium";
    document.body.dataset.accent = accent;
    pinnedOpen = localStorage.getItem("trainerdock.overlayAutoCollapse") === "0";
    syncPinButton();

    metadata.clear();
    for (const entry of JSON.parse(localStorage.getItem("trainerdock.library.v1") || "[]")) {
      if (Number.isSafeInteger(entry.trainer?.id)) metadata.set(entry.trainer.id, entry.trainer);
    }
    translatedOptions.clear();
    for (const [label, chinese] of JSON.parse(localStorage.getItem("trainerdock.optionTranslations") || "[]")) {
      if (typeof label === "string" && typeof chinese === "string") translatedOptions.set(label, chinese);
    }
    pinnedControls.clear();
    for (const [id, list] of JSON.parse(localStorage.getItem("trainerdock.pinnedControls.v1") || "[]")) {
      if (Number.isSafeInteger(id) && Array.isArray(list)) pinnedControls.set(id, new Set(list));
    }
    trainerPresets.clear();
    for (const [id, cfg] of JSON.parse(localStorage.getItem("trainerdock.presets.v1") || "[]")) {
      if (Number.isSafeInteger(id) && cfg && Array.isArray(cfg.items)) trainerPresets.set(id, cfg);
    }
    recentPlayed.clear();
    for (const [id, ts] of JSON.parse(localStorage.getItem("trainerdock.recentPlayed.v1") || "[]")) {
      if (Number.isSafeInteger(id) && Number.isFinite(ts)) recentPlayed.set(id, ts);
    }
  } catch {}
}

function savePinnedControls() {
  try {
    localStorage.setItem(
      "trainerdock.pinnedControls.v1",
      JSON.stringify([...pinnedControls].map(([id, set]) => [id, [...set]]))
    );
    syncChannel?.postMessage({ type: "pins-updated" });
  } catch {}
}

function syncPinButton() {
  const btn = $("ov-btn-pin");
  if (!btn) return;
  btn.classList.toggle("active", pinnedOpen);
  btn.setAttribute("aria-pressed", String(pinnedOpen));
  btn.title = pinnedOpen ? "取消固定，移出后自动收起" : "固定展开面板";
}

function formatOverlayShortcut(raw) {
  const s = String(raw || "Alt+`");
  return s.replace(/\+`$/, "+~").replace(/\+/g, " + ");
}

function defaultHintText() {
  const shortcut = formatOverlayShortcut(prefs?.options?.overlayShortcut);
  return pinnedOpen ? shortcut + " 收起" : "移出自动收起 · " + shortcut;
}

function flashHint(text, tone = "ok") {
  const el = $("ov-foot-hint");
  if (!el) return;
  clearTimeout(toastTimer);
  el.textContent = text;
  el.title = text;
  el.classList.toggle("toast-ok", tone === "ok");
  el.classList.toggle("toast-err", tone === "err");
  toastTimer = setTimeout(() => {
    toastTimer = null;
    el.classList.remove("toast-ok", "toast-err");
    el.textContent = defaultHintText();
    el.removeAttribute("title");
  }, tone === "err" ? 4200 : 2200);
}

function gameTitleFor(id, fallbackName = "") {
  const trainer = metadata.get(id);
  const raw = trainer?.title || fallbackName || ("修改器 #" + id);
  const key = normalized(raw);
  return titleIndex.get(key) || strippedTitleIndex.get(stripEdition(key)) || raw;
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

function togglePin(trainerId, field) {
  let set = pinnedControls.get(trainerId);
  if (!set) {
    set = new Set();
    pinnedControls.set(trainerId, set);
  }
  if (set.has(field)) set.delete(field);
  else set.add(field);
  savePinnedControls();
  lastRenderSig = "";
  render();
}

async function ensureTranslations(trainerId, items) {
  if (translatedTrainerId === trainerId) return;
  const missing = [...new Set(items.map((it) => it.label).filter((l) => l && !translatedOptions.has(l)))];
  if (!missing.length) {
    translatedTrainerId = trainerId;
    return;
  }
  translatedTrainerId = trainerId;
  try {
    const out = await invoke("translate_options", { labels: missing });
    let added = false;
    missing.forEach((label, idx) => {
      const zh = out?.[idx];
      if (typeof zh === "string" && /\p{Script=Han}/u.test(zh)) {
        translatedOptions.set(label, zh);
        added = true;
      }
    });
    if (added) {
      localStorage.setItem("trainerdock.optionTranslations", JSON.stringify([...translatedOptions]));
      lastRenderSig = "";
      render();
    }
  } catch {}
}

async function applyControl(trainerId, item, changes) {
  const field = JSON.stringify([item.key, item.label]);
  if (activeSession?.id !== trainerId || activeSession.gameConnection !== "connected" || controlsUnavailable) return;
  const instance = activeSession.instanceId;
  const sameSession = () => activeSession?.id === trainerId && activeSession.instanceId === instance;
  const pendingKey = JSON.stringify([instance, field]);
  if (pendingFields.has(pendingKey) || panelActions.busy(trainerId, instance, field)) return;
  pendingFields.add(pendingKey);
  clearTimeout(leaveTimer);
  try {
    const native = item.enabled !== undefined;
    const command = native ? "apply_trainer_panel_control" : "trigger_trainer_panel_shortcut";
    const args = { id: trainerId, instanceId: instance, key: item.key, detailed: true };
    if (native) Object.assign(args, { label: item.label, followUp: true }, changes);
    const context = { session: activeSession, version: prefs?.version, game: gameTitleFor(trainerId),
      source: "悬浮窗", name: translatedOptions.get(item.label) || item.label, key: item.key };
    const report = await panelActions.apply(trainerId, instance, field, context, changes, () => invoke(command, args));
    if (!report || !sameSession()) return;
    if (report.error) {
      if (["等待游戏启动并连接修改器。", "暂时无法读取修改器控件。"].includes(report.error)) controlsUnavailable = true;
      return;
    }
    if (changes.value !== undefined && drafts.get(field) === changes.value) drafts.delete(field);
    syncChannel?.postMessage({ type: "panel-changed", id: trainerId });
  } finally {
    pendingFields.delete(pendingKey);
    scheduleCollapse();
    lastRenderSig = "";
    render();
    void refreshState();
  }
}

async function applyPreset(trainerId, preset) {
  if (presetBusy) return;
  presetBusy = true;
  let okCount = 0;
  for (const item of preset.controls || []) {
    try {
      const payload = { id: trainerId, key: item.key, label: item.label };
      if (item.checked !== undefined && item.checked !== null) payload.checked = item.checked;
      if (item.value !== undefined && item.value !== null) payload.value = item.value;
      await invoke("apply_trainer_panel_control", payload);
      okCount++;
    } catch {}
  }
  presetBusy = false;
  scheduleCollapse();
  if (okCount > 0) {
    flashHint("已启用预设「" + preset.name + "」（" + okCount + " 项）");
    syncChannel?.postMessage({ type: "panel-changed", id: trainerId });
    await refreshState();
  } else {
    flashHint("未能应用预设，请确认游戏已连接", "err");
  }
}

async function quickLaunchFromOverlay(id, file) {
  clearTimeout(leaveTimer);
  try {
    flashHint("正在后台启动修改器…");
    await invoke("launch_trainer", { id, key: file.key, rootId: file.rootId, panelMode: true });
    syncChannel?.postMessage({ type: "panel-changed", id });
    await refreshState();
    flashHint("已启动修改器，连接游戏后即可直接开关");
  } catch (err) {
    flashHint(String(err), "err");
  } finally {
    scheduleCollapse();
  }
}

function visibleControlsFor(trainerId, items) {
  const pinnedSet = pinnedControls.get(trainerId) || new Set();
  const q = normalized(searchQuery);
  return items.filter((it) => {
    const field = JSON.stringify([it.key, it.label]);
    if (filterMode === "active" && it.checked !== true) return false;
    if (filterMode === "pinned" && !pinnedSet.has(field)) return false;
    if (!["all", "active", "pinned"].includes(filterMode) &&
        controlCategory(it.label, translatedOptions.get(it.label) || it.label) !== filterMode) return false;
    if (!q) return true;
    const zh = translatedOptions.get(it.label) || "";
    return normalized((it.key || "") + " " + it.label + " " + zh).includes(q);
  });
}

function renderControlRow(trainerId, item, idx, connected) {
  const field = JSON.stringify([item.key, item.label]);
  const zhName = translatedOptions.get(item.label) || item.label;
  const pinned = pinnedControls.get(trainerId)?.has(field);
  const bindings = prefs?.hotkeyBindings?.[trainerId] || [];
  const customShortcut = bindings.find((b) => b.key === item.key && b.label === item.label)?.shortcut;
  const keyText = customShortcut ? "⚡ " + customShortcut : (item.key || "");
  const isNative = item.enabled !== undefined;
  const isSwitch = isNative && (item.switchable ?? (item.checked !== null));
  const disabled = !connected || (isNative && !item.enabled) || pendingFields.has(JSON.stringify([activeSession.instanceId, field]));

  const starBtn = h("button", {
    type: "button",
    class: "ov-star" + (pinned ? " pinned" : ""),
    title: pinned ? "取消常用置顶" : "收藏到悬浮窗常用项",
    onclick: (e) => {
      e.stopPropagation();
      togglePin(trainerId, field);
    }
  }, pinned ? "★" : "☆");

  let primaryTrigger = null;
  const copy = panelActions.copyButton(trainerId, activeSession.instanceId, field);
  const rightNodes = [];
  if (keyText) {
    rightNodes.push(h("button", {
      type: "button",
      class: "ov-kbd" + (customShortcut ? " custom" : ""),
      disabled,
      title: "触发 " + zhName,
      onclick: () => primaryTrigger?.click()
    }, keyText));
  }

  if (isSwitch) {
    const sw = h("button", {
      type: "button",
      class: "ov-switch",
      role: "switch",
      "aria-checked": item.checked === null ? null : String(item.checked),
      "aria-label": zhName,
      disabled: disabled || item.checked === null,
      onclick: () => {
        const retry = panelActions.retry(trainerId, activeSession.instanceId, field);
        const changes = retry?.checked === !item.checked ? { ...retry } : { checked: !item.checked };
        if (!item.checked && drafts.has(field)) changes.value = drafts.get(field);
        void applyControl(trainerId, item, changes);
      }
    });
    panelActions.bind(sw, trainerId, activeSession.instanceId, field);
    primaryTrigger = sw;
    rightNodes.push(sw);
  } else if (!isNative || item.value === null) {
    const act = h("button", {
      type: "button",
      class: "ov-act-btn",
      disabled,
      onclick: () => void applyControl(trainerId, item, {})
    }, isNative ? "执行" : "触发");
    panelActions.bind(act, trainerId, activeSession.instanceId, field);
    primaryTrigger = act;
    rightNodes.push(act);
  }

  let numBar = null;
  if (isNative && item.value !== null) {
    const input = h("input", {
      type: "text",
      inputmode: "decimal",
      maxlength: 20,
      class: "ov-num-input",
      "data-field": field,
      disabled: !connected || !item.enabled,
      "aria-label": zhName + " 数值"
    });
    input.value = drafts.get(field) ?? item.value;
    input.addEventListener("input", () => {
      if (input.value === item.value) drafts.delete(field);
      else drafts.set(field, input.value);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void applyControl(trainerId, item, { value: input.value });
      }
    });
    const step = (sym, dir) => h("button", {
      type: "button",
      class: "ov-step",
      disabled,
      onclick: () => {
        const nextVal = stepNumericValue(input.value, dir);
        input.value = nextVal;
        drafts.set(field, nextVal);
        if (isSwitch && item.checked) void applyControl(trainerId, item, { value: nextVal });
      }
    }, sym);
    const applyBtn = !isSwitch ? h("button", {
      type: "button",
      class: "ov-act-btn",
      disabled,
      onclick: () => void applyControl(trainerId, item, { value: input.value })
    }, "应用") : null;
    if (applyBtn) panelActions.bind(applyBtn, trainerId, activeSession.instanceId, field);
    if (!primaryTrigger) primaryTrigger = applyBtn;
    numBar = h("div", "ov-num-bar", step("−", -1), input, step("+", 1), applyBtn ? copy : null, applyBtn);
  }

  const row = h("div", {
    class: "ov-row" + (item.checked === true ? " is-active" : "") + (idx === kbIndex ? " kb-focus" : ""),
    "data-kb-idx": String(idx)
  },
    h("div", "ov-row-main",
      h("div", "ov-row-left", starBtn, h("span", { class: "ov-name", title: zhName !== item.label ? item.label : null }, zhName)),
      h("div", "ov-row-right", ...rightNodes, !isNative || isSwitch || item.value === null ? copy : null)),
    numBar);
  row._trigger = primaryTrigger;
  return row;
}

function renderIdleBody() {
  $("ov-toolbar").hidden = true;
  $("ov-presets").hidden = true;
  const ownedIds = Object.keys(filesByGame).map(Number);
  const exeCandidates = ownedIds
    .map((id) => {
      const files = filesByGame[id] || [];
      const exe = files.find((f) => /\.exe$/i.test(f.name));
      return exe ? { id, exe, recent: recentPlayed.get(id) || 0 } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.recent - a.recent)
    .slice(0, 6);

  const body = $("ov-list");
  if (!exeCandidates.length) {
    body.replaceChildren(
      h("div", "ov-empty",
        h("span", null, "当前没有运行中的修改器"),
        h("span", null, "先在主窗口下载或启动修改器，进入游戏后即可在此直接开关功能。"),
        h("button", {
          type: "button",
          class: "ov-cap-btn primary",
          onclick: () => void invoke("open_main_from_overlay", { trainerId: null })
        }, "打开 TrainerDock 主窗口"))
    );
    return;
  }

  body.replaceChildren(
    h("div", "ov-launch-hint", "尚未启动修改器 · 可在下方一键后台挂起："),
    h("div", "ov-launch-list", exeCandidates.map(({ id, exe }) =>
      h("div", "ov-launch-item",
        h("div", "ov-launch-info",
          h("strong", null, gameTitleFor(id, exe.name)),
          h("span", null, exe.name)),
        h("button", {
          type: "button",
          class: "ov-cap-btn primary",
          onclick: () => void quickLaunchFromOverlay(id, exe)
        }, "▶ 启动"))
    ))
  );
}

function updateCoverLight() {
  const url = document.body.classList.contains("window-effects") && metadata.get(activeSession?.id)?.cover || null;
  if (url === coverLightUrl) return;
  coverLightUrl = url;
  const light = $("ov-cover-light");
  light.hidden = true;
  light.removeAttribute("src");
  if (!url) return;
  void invoke("cover_image", { url }).then((src) => {
    if (coverLightUrl === url && typeof src === "string" && src.startsWith("data:image/")) {
      light.src = src;
      light.hidden = false;
    }
  }).catch(() => {});
}

function syncMaterial() {
  const effects = prefs?.options?.visualEffects !== false && !materialQueries.some(query => query.matches);
  document.body.classList.toggle("window-effects", effects);
  const transparency = materialQueries.some(query => query.matches) ? 0 : Math.min(25, prefs?.options?.overlayTransparency ?? 16);
  $("ov-pod").style.setProperty("--ov-panel-opacity", String(1 - transparency / 100));
  updateCoverLight();
  const pod = $("ov-pod");
  const expanded = overlayVisible && !collapsed && !closing && !document.hidden;
  const enable = effects && expanded;
  if (enable === acrylicRequested) return;
  acrylicRequested = enable;
  const revision = ++materialRevision;
  if (!enable) {
    document.body.classList.remove("acrylic-panel");
    void invoke("set_overlay_acrylic", { enabled: false }).catch(() => {});
    return;
  }
  // Keep the native backdrop out of the expand and collapse animation.
  void Promise.allSettled(pod.getAnimations().map(animation => animation.finished)).then(async () => {
    if (revision !== materialRevision) return;
    const active = await invoke("set_overlay_acrylic", { enabled: true }).catch(() => false);
    if (revision === materialRevision) document.body.classList.toggle("acrylic-panel", active === true);
  });
}

for (const query of materialQueries) query.addEventListener("change", syncMaterial);

function render(force = false) {
  if (!canReadPanel()) return;
  if (toastTimer === null) {
    $("ov-foot-hint").textContent = defaultHintText();
  }

  updateCoverLight();
  const session = activeSession;
  const trainerId = session?.id || 0;
  const connected = session?.ready && session.gameConnection === "connected" && !controlsUnavailable;
  const shortcuts = nativeControls.length ? nativeControls : (panelInfo?.session?.shortcuts || []);
  const activeCount = shortcuts.filter((it) => it.checked === true).length;
  const title = session ? gameTitleFor(trainerId) : "TrainerDock";
  const connText = !session
    ? "未启动修改器"
    : !session.ready
      ? "正在挂起修改器…"
      : connected
        ? ("已连接游戏" + (activeCount ? " · 已开 " + activeCount + " 项" : ""))
        : session.gameConnection === "connected" ? "正在重新读取修改器控件…"
        : session.gameConnection === "waitingForTrainer"
          ? "检测到游戏，等待挂载"
          : "等待游戏启动";

  $("ov-head-dot").className = "ov-dot" + (!session ? "" : connected ? " connected" : " waiting");
  $("ov-head-title").textContent = session ? title : "悬浮控制舱";
  $("ov-head-sub").textContent = connText;

  // Avoid disrupting active numeric input typing unless forced
  const activeInput = document.activeElement;
  const typingNumber = activeInput?.classList?.contains("ov-num-input");
  const visible = visibleControlsFor(trainerId, shortcuts);
  const sig = JSON.stringify([
    collapsed,
    trainerId,
    session?.ready,
    session?.gameConnection,
    filterMode,
    searchQuery,
    kbIndex,
    controlsUnavailable,
    shortcuts.length,
    activeCount,
    visible,
    [...(pinnedControls.get(trainerId) || [])],
    prefs?.hotkeyBindings?.[trainerId] || [],
    session ? null : filesByGame,
    trainerPresets.get(trainerId)?.items,
    translatedOptions.size
  ]);
  if (sig === lastRenderSig || (!force && typingNumber && connected)) return;
  lastRenderSig = sig;

  if (!session) {
    renderIdleBody();
    return;
  }

  if (shortcuts.length) void ensureTranslations(trainerId, shortcuts);

  const pinnedSet = pinnedControls.get(trainerId) || new Set();
  $("ov-toolbar").hidden = shortcuts.length === 0;
  if (shortcuts.length) {
    const pillSpecs = panelFilters(shortcuts.length, activeCount, pinnedSet.size);
    $("ov-pills").replaceChildren(...pillSpecs.map(([key, label, count]) =>
      h("button", {
        type: "button",
        class: "ov-pill" + (filterMode === key ? " active" : ""),
        "aria-pressed": String(filterMode === key),
        onclick: () => selectFilter(key)
      }, count ? label + " " + count : label)
    ));
  }

  const presetCfg = trainerPresets.get(trainerId);
  const presetItems = presetCfg?.items || [];
  $("ov-presets").hidden = !presetItems.length;
  if (presetItems.length) {
    $("ov-presets").replaceChildren(
      h("span", { style: "font-size:10.5px;color:var(--ov-muted);flex-shrink:0" }, "预设："),
      ...presetItems.map((p) =>
        h("button", {
          type: "button",
          class: "ov-preset-chip",
          disabled: !connected,
          onclick: () => void applyPreset(trainerId, p)
        }, "⚡ " + p.name)
      )
    );
  }

  const body = $("ov-body");
  const children = [];
  if (panelInfo && !panelInfo.hostElevated) {
    children.push(h("div", "ov-banner",
      h("span", null, "未以管理员权限运行，部分游戏热键可能被拦截"),
      h("button", {
        type: "button",
        class: "ov-act-btn",
        onclick: () => void invoke("restart_elevated")
      }, "提权重启")));
  }
  if (session.gameConnection === "waitingForGame") {
    const exeName = prefs?.gameExecutables?.[trainerId];
    if (exeName || gameLaunchAttempts.has(trainerId)) {
      children.push(gameLaunchActions(trainerId, true));
    }
  }

  if (kbIndex >= visible.length) kbIndex = visible.length - 1;
  if (!shortcuts.length) {
    children.push(h("div", "ov-empty", h("span", null, session.ready ? "正在读取修改器控件…" : "正在等待修改器初始化…")));
  } else if (!visible.length) {
    children.push(h("div", "ov-empty",
      h("span", null, searchQuery ? "没有匹配「" + searchQuery + "」的功能" : "当前筛选下暂无项目"),
      filterMode !== "all" ? h("button", {
        type: "button",
        class: "ov-act-btn",
        onclick: () => selectFilter("all")
      }, "查看全部 " + shortcuts.length + " 项") : null));
  } else {
    children.push(...visible.map((item, idx) => renderControlRow(trainerId, item, idx, connected)));
  }

  const scroll = body.scrollTop;
  $("ov-list").replaceChildren(...children);
  body.scrollTop = scroll;
}

function savedFilter(id) {
  if (!id) return "all";
  try {
    const filter = localStorage.getItem(filterKey + id);
    return panelFilters(0, 0, 0).some(([key]) => key === filter) ? filter : "all";
  } catch {
    return "all";
  }
}

function selectFilter(filter) {
  filterMode = filter;
  if (activeSession) {
    try { localStorage.setItem(filterKey + activeSession.id, filter); } catch {}
  }
  kbIndex = -1;
  render(true);
}

function canReadPanel() {
  return overlayVisible && !collapsed && !document.hidden;
}

async function readPanel(revision) {
  const [settings, next] = await Promise.all([
    prefs || invoke("get_settings"),
    invoke("active_panel_session")
  ]);
  if (revision !== stateRevision || !canReadPanel()) return;
  prefs = settings;
  syncMaterial();
  const same = next && activeSession && next.id === activeSession.id &&
    next.instanceId === activeSession.instanceId && next.key === activeSession.key && next.rootId === activeSession.rootId;
  if (!same && (activeSession || next)) {
    if (activeSession) clearGameLaunch(activeSession.id);
    drafts.clear();
    kbIndex = -1;
    panelInfo = null;
    controlsUnavailable = false;
    nativeControls = [];
    filterMode = savedFilter(next?.id);
    searchQuery = $("ov-search").value = "";
    $("ov-body").scrollTop = 0;
  }
  const changedSession = !same && Boolean(activeSession || next);
  activeSession = next;
  if (changedSession) {
    lastRenderSig = "";
    render(true);
  }
  if (next && next.gameConnection !== "waitingForGame") clearGameLaunch(next.id);
  if (next) {
    const [info, controls] = await Promise.all([
      panelInfo || invoke("trainer_panel", { id: next.id }).catch(() => null),
      next.ready ? invoke("trainer_panel_controls", { id: next.id }).catch(() => null) : []
    ]);
    if (revision !== stateRevision || !canReadPanel()) return;
    panelInfo = info;
    controlsUnavailable = controls === null || (!controls.length && nativeControls.length > 0);
    if (!controlsUnavailable) nativeControls = controls;
  } else if (!libraryReadAt || Date.now() - libraryReadAt > 30000) {
    const files = await invoke("local_library");
    if (revision !== stateRevision || !canReadPanel()) return;
    filesByGame = files;
    libraryReadAt = Date.now();
  }
  render();
  $("ov-presets").inert = controlsUnavailable;
  $("ov-body").inert = false;
}

function refreshState() {
  clearTimeout(pollTimer);
  if (!canReadPanel()) return;
  if (refreshPromise) {
    refreshAgain = true;
    return refreshPromise;
  }
  refreshPromise = (async () => {
    do {
      refreshAgain = false;
      try {
        await readPanel(stateRevision);
      } catch (error) {
        if (canReadPanel()) {
          if (activeSession) {
            controlsUnavailable = true;
            render(true);
          } else {
            flashHint(String(error), "err");
          }
        }
      }
    } while (refreshAgain && canReadPanel());
  })().finally(() => {
    refreshPromise = null;
    if (canReadPanel()) pollTimer = setTimeout(refreshState, activeSession ? 1500 : 4000);
  });
  return refreshPromise;
}

function syncVisibility() {
  stateRevision++;
  clearTimeout(pollTimer);
  clearTimeout(hoverTimer);
  clearTimeout(leaveTimer);
  const root = $("ov-root");
  const pod = $("ov-pod");
  const expanded = overlayVisible && !collapsed;
  if (!expanded) {
    closeRequest++;
    closing = false;
    root.classList.remove("is-expanded");
    pod.hidden = true;
  } else if (pod.hidden) {
    pod.hidden = false;
    // Commit the resting style once so the first expanded frame can transition.
    void pod.offsetWidth;
    root.classList.add("is-expanded");
  }
  syncMaterial();
  $("ov-orb").inert = expanded;
  // Keep the last rendered list and scroll position while verifying the session.
  $("ov-body").inert = $("ov-presets").inert = true;
  if (!canReadPanel()) return;
  if (sharedStorageDirty) {
    reloadSharedStorage();
    sharedStorageDirty = false;
    lastRenderSig = "";
  }
  void refreshState();
}

function acceptStatus(status) {
  if (!status) return;
  const [x, y] = status.collapsed ? [0, 0] : status.orbOffset || [0, 0];
  $("ov-root").style.setProperty("--orb-x", x + "px");
  $("ov-root").style.setProperty("--orb-y", y + "px");
  if (overlayVisible === status.visible && collapsed === status.collapsed) return;
  overlayVisible = status.visible;
  collapsed = status.collapsed;
  syncVisibility();
}

async function changeShape(compact, restoreFocus = false, manual = true) {
  if (!overlayVisible) return;
  if (!compact && closing) {
    closeRequest++;
    closing = false;
    $("ov-root").classList.add("is-expanded");
    syncMaterial();
    if (nativeShape) await nativeShape;
  }
  if (compact === collapsed || nativeShape || closing || !overlayVisible) return;
  if (compact) {
    const request = ++closeRequest;
    closing = true;
    manualClose = manual;
    syncMaterial();
    $("ov-root").classList.remove("is-expanded");
    // Flush the transition before collecting its completion promises.
    const pod = $("ov-pod");
    void getComputedStyle(pod).opacity;
    await Promise.allSettled(pod.getAnimations().map((a) => a.finished));
    if (request !== closeRequest || !overlayVisible) return;
    if (manual) hoverBlockedUntil = performance.now() + 350;
  }
  try {
    nativeShape = invoke("set_overlay_collapsed", { collapsed: compact, restoreFocus }).then(acceptStatus);
    await nativeShape;
  } catch (error) {
    $("ov-root").classList.toggle("is-expanded", !collapsed);
    flashHint(String(error), "err");
  } finally {
    nativeShape = null;
    closing = false;
    syncMaterial();
    if (!compact && !$("ov-root").matches(":hover")) scheduleCollapse();
  }
}

function fitOverlay() {
  if (!canReadPanel() || closing || !$("ov-list").childElementCount) return;
  // Measure natural content independently of the native window's rounded height.
  const pod = $("ov-pod");
  const verticalEdges = (element) => {
    const style = getComputedStyle(element);
    return ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"]
      .reduce((total, prop) => total + parseFloat(style[prop]), 0);
  };
  const chrome = [...pod.children].filter(el => el !== $("ov-body") && !el.hidden)
    .reduce((total, el) => total + parseFloat(getComputedStyle(el).height), 0);
  const height = Math.min(512, Math.ceil(chrome + verticalEdges($("ov-root")) +
    verticalEdges(pod) + verticalEdges($("ov-body")) + parseFloat(getComputedStyle($("ov-list")).height)));
  if (height === lastHeight) return;
  lastHeight = height;
  void invoke("fit_overlay_content", { height }).catch(() => { lastHeight = 0; });
}
const sizeObserver = new ResizeObserver(fitOverlay);
for (const element of [$("ov-list"), ...$("ov-pod").children]) {
  if (element === $("ov-body")) continue;
  sizeObserver.observe(element);
}

function scheduleCollapse() {
  clearTimeout(leaveTimer);
  if (pinnedOpen || !canReadPanel()) return;
  leaveTimer = setTimeout(() => {
    if (pinnedOpen || !canReadPanel() || $("ov-root").matches(":hover") ||
        pendingFields.size || presetBusy) return;
    void changeShape(true, true, false);
  }, 340);
}

const orb = $("ov-orb");
orb.addEventListener("pointerenter", () => {
  clearTimeout(hoverTimer);
  if (performance.now() >= hoverBlockedUntil) hoverTimer = setTimeout(() => void changeShape(false), 85);
});
orb.addEventListener("pointerleave", () => clearTimeout(hoverTimer));
orb.addEventListener("click", () => void changeShape(false));

$("ov-root").addEventListener("pointerenter", () => {
  clearTimeout(leaveTimer);
  if (closing && !manualClose) void changeShape(false);
});
$("ov-root").addEventListener("pointerleave", scheduleCollapse);
document.addEventListener("focusout", scheduleCollapse);
window.addEventListener("blur", scheduleCollapse);

$("ov-btn-pin").addEventListener("click", () => {
  pinnedOpen = !pinnedOpen;
  try {
    localStorage.setItem("trainerdock.overlayAutoCollapse", pinnedOpen ? "0" : "1");
  } catch {}
  syncPinButton();
  scheduleCollapse();
  flashHint(pinnedOpen ? "已固定展开面板" : "移出后自动收起");
});

$("ov-btn-main").addEventListener("click", () => {
  const id = activeSession?.id ?? null;
  void invoke("open_main_from_overlay", { trainerId: id }).catch(error => flashHint(String(error), "err"));
});

$("ov-search").addEventListener("input", (e) => {
  searchQuery = e.target.value.trim();
  kbIndex = -1;
  lastRenderSig = "";
  render(true);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    if (document.activeElement === $("ov-search") && searchQuery) {
      $("ov-search").value = "";
      searchQuery = "";
      lastRenderSig = "";
      render(true);
      return;
    }
    void changeShape(true, true);
    return;
  }
  const inInput = document.activeElement?.tagName === "INPUT";
  if (inInput || $("ov-body").inert) return;
  const rows = [...document.querySelectorAll("#ov-body .ov-row")];
  if (!rows.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    kbIndex = (kbIndex + 1) % rows.length;
    rows.forEach((r, i) => r.classList.toggle("kb-focus", i === kbIndex));
    rows[kbIndex]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    kbIndex = (kbIndex - 1 + rows.length) % rows.length;
    rows.forEach((r, i) => r.classList.toggle("kb-focus", i === kbIndex));
    rows[kbIndex]?.scrollIntoView({ block: "nearest" });
  } else if ((e.key === "Enter" || e.key === " ") && kbIndex >= 0 && rows[kbIndex]) {
    e.preventDefault();
    rows[kbIndex]._trigger?.click();
  }
});

document.addEventListener("visibilitychange", syncVisibility);

function sharedDataChanged(settingsChanged = false) {
  if (settingsChanged) prefs = null;
  if (!canReadPanel()) {
    sharedStorageDirty = true;
    return;
  }
  reloadSharedStorage();
  lastRenderSig = "";
  if (settingsChanged) {
    void refreshState();
  } else {
    render();
  }
}

const overlayStorageKeys = new Set([
  "trainerdock.accent", "trainerdock.library.v1", "trainerdock.optionTranslations",
  "trainerdock.pinnedControls.v1", "trainerdock.presets.v1", "trainerdock.recentPlayed.v1",
  "trainerdock.overlayAutoCollapse"
]);
window.addEventListener("storage", (event) => {
  if (event.key && !overlayStorageKeys.has(event.key)) return;
  if (event.key === "trainerdock.library.v1") libraryReadAt = 0;
  sharedDataChanged();
});

syncChannel?.addEventListener("message", ({ data }) => {
  if (data?.type === "panel-feedback") return;
  if (data?.type === "panel-changed") { void refreshState(); return; }
  sharedDataChanged(data?.type === "settings-changed");
});

(async function init() {
  await tauriEvent.listen("overlay:collapse", ({ payload }) => void changeShape(true, payload));
  await tauriEvent.listen("overlay:state", ({ payload }) => acceptStatus(payload));
  await tauriEvent.listen("overlay:session-ended", () => {
    stateRevision++;
    if (activeSession) clearGameLaunch(activeSession.id);
    controlsUnavailable = false;
    activeSession = panelInfo = null;
    updateCoverLight();
    nativeControls = [];
    drafts.clear();
    filterMode = "all";
    searchQuery = $("ov-search").value = "";
    kbIndex = -1;
    $("ov-body").inert = $("ov-presets").inert = true;
    $("ov-toolbar").hidden = $("ov-presets").hidden = true;
    $("ov-head-title").textContent = "悬浮控制面板";
    $("ov-head-sub").textContent = "未启动修改器";
    $("ov-head-dot").className = "ov-dot";
    $("ov-list").replaceChildren();
    libraryReadAt = 0;
    lastRenderSig = "";
    void refreshState();
  });
  await tauriEvent.listen("panel:updated", () => void refreshState());
  const revision = stateRevision;
  const status = await invoke("overlay_status");
  if (revision === stateRevision) acceptStatus(status);
})();
