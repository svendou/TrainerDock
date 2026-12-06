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

let prefs = null;
let filesByGame = {};
let activeSession = null;
let panelInfo = null;
let nativeControls = [];
let collapsed = false;
let pinnedOpen = true;
let filterMode = "smart";
let searchQuery = "";
let kbIndex = -1;
let busyUntil = 0;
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
    pinnedOpen = localStorage.getItem("trainerdock.overlayAutoCollapse") !== "1";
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
  btn.title = pinnedOpen ? "当前：常驻展开（点击改为切回游戏自动收为小胶囊）" : "当前：失焦自动收为胶囊（点击改为常驻展开）";
}

function formatOverlayShortcut(raw) {
  const s = String(raw || "Alt+`");
  return s.replace(/\+`$/, "+~").replace(/\+/g, " + ");
}

function defaultHintText() {
  return "按 " + formatOverlayShortcut(prefs?.options?.overlayShortcut) + " 呼出或收起回游戏";
}

function flashHint(text, isError = false) {
  const el = $("ov-foot-hint");
  if (!el) return;
  clearTimeout(toastTimer);
  el.textContent = text;
  el.classList.toggle("toast-ok", !isError);
  el.classList.toggle("toast-err", isError);
  toastTimer = setTimeout(() => {
    el.classList.remove("toast-ok", "toast-err");
    el.textContent = defaultHintText();
  }, isError ? 4200 : 2200);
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
  if (pendingFields.has(field)) return;
  pendingFields.add(field);
  busyUntil = Date.now() + 800;
  try {
    if (item.enabled !== undefined) {
      const res = await invoke("apply_trainer_panel_control", {
        id: trainerId,
        key: item.key,
        label: item.label,
        ...changes
      });
      if (changes.value !== undefined) drafts.delete(field);
      if (typeof res?.checked === "boolean") {
        const target = nativeControls.find((c) => c.key === item.key && c.label === item.label);
        if (target) target.checked = res.checked;
        flashHint((res.checked ? "已开启：" : "已关闭：") + (translatedOptions.get(item.label) || item.label));
      } else {
        flashHint("已应用：" + (translatedOptions.get(item.label) || item.label));
      }
    } else {
      await invoke("trigger_trainer_panel_shortcut", { id: trainerId, key: item.key });
      flashHint("已触发 " + item.key);
    }
    syncChannel?.postMessage({ type: "panel-changed", id: trainerId });
  } catch (err) {
    flashHint(String(err), true);
  } finally {
    pendingFields.delete(field);
    busyUntil = Date.now() + 350;
    lastRenderSig = "";
    render();
    setTimeout(() => void refreshState(true), 220);
  }
}

async function applyPreset(trainerId, preset) {
  busyUntil = Date.now() + 1500;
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
  if (okCount > 0) {
    flashHint("已启用预设「" + preset.name + "」（" + okCount + " 项）");
    syncChannel?.postMessage({ type: "panel-changed", id: trainerId });
    await refreshState(true);
  } else {
    flashHint("未能应用预设，请确认游戏已连接", true);
  }
}

async function quickLaunchFromOverlay(id, file) {
  busyUntil = Date.now() + 1500;
  try {
    flashHint("正在后台启动修改器…");
    await invoke("launch_trainer", { id, key: file.key, rootId: file.rootId, panelMode: true });
    syncChannel?.postMessage({ type: "panel-changed", id });
    await refreshState(true);
    flashHint("已启动修改器，连接游戏后即可直接开关");
  } catch (err) {
    flashHint(String(err), true);
  }
}

function syncWindowHeight() {
  if (collapsed) return;
  const pod = $("ov-pod");
  const body = $("ov-body");
  if (!pod || !body) return;
  const chromeH = 44
    + ($("ov-toolbar").hidden ? 0 : $("ov-toolbar").offsetHeight)
    + ($("ov-presets").hidden ? 0 : $("ov-presets").offsetHeight)
    + 30;
  const contentH = body.scrollHeight + 4;
  const desired = Math.max(192, Math.min(520, chromeH + contentH + 6));
  void invoke("resize_overlay", { height: desired }).catch(() => {});
}

function visibleControlsFor(trainerId, items) {
  const pinnedSet = pinnedControls.get(trainerId) || new Set();
  const hasSmartItems = items.some((it) => it.checked === true || pinnedSet.has(JSON.stringify([it.key, it.label])));
  const effectiveFilter = filterMode === "smart" && !hasSmartItems ? "all" : filterMode;
  const q = normalized(searchQuery);
  return [...items]
    .sort((a, b) => {
      const pa = pinnedSet.has(JSON.stringify([a.key, a.label]));
      const pb = pinnedSet.has(JSON.stringify([b.key, b.label]));
      if (pa !== pb) return Number(pb) - Number(pa);
      return Number(b.checked === true) - Number(a.checked === true);
    })
    .filter((it) => {
      const field = JSON.stringify([it.key, it.label]);
      if (effectiveFilter === "smart" && !(it.checked === true || pinnedSet.has(field))) return false;
      if (effectiveFilter === "active" && it.checked !== true) return false;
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
  const isSwitch = isNative && item.checked !== null;
  const disabled = !connected || (isNative && !item.enabled) || pendingFields.has(field);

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
      "aria-checked": String(Boolean(item.checked)),
      "aria-label": zhName,
      disabled,
      onclick: () => {
        const changes = { checked: !item.checked };
        if (!item.checked && drafts.has(field)) changes.value = drafts.get(field);
        void applyControl(trainerId, item, changes);
      }
    });
    primaryTrigger = sw;
    rightNodes.push(sw);
  } else if (!isNative || item.value === null) {
    const act = h("button", {
      type: "button",
      class: "ov-act-btn",
      disabled,
      onclick: () => void applyControl(trainerId, item, {})
    }, isNative ? "执行" : "触发");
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
    if (!primaryTrigger) primaryTrigger = applyBtn;
    numBar = h("div", "ov-num-bar", step("−", -1), input, step("+", 1), applyBtn);
  }

  const row = h("div", {
    class: "ov-row" + (item.checked === true ? " is-active" : "") + (idx === kbIndex ? " kb-focus" : ""),
    "data-kb-idx": String(idx)
  },
    h("div", "ov-row-main",
      h("div", "ov-row-left", starBtn, h("span", { class: "ov-name", title: zhName !== item.label ? item.label : null }, zhName)),
      h("div", "ov-row-right", ...rightNodes)),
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

  const body = $("ov-body");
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

function render(force = false) {
  $("ov-capsule").hidden = !collapsed;
  $("ov-pod").hidden = collapsed;
  if (!$("ov-foot-hint").classList.contains("toast-ok") && !$("ov-foot-hint").classList.contains("toast-err")) {
    $("ov-foot-hint").textContent = defaultHintText();
  }

  const session = activeSession;
  const trainerId = session?.id || 0;
  const connected = session?.gameConnection === "connected";
  const shortcuts = nativeControls.length ? nativeControls : (panelInfo?.session?.shortcuts || []);
  const activeCount = shortcuts.filter((it) => it.checked === true).length;
  const title = session ? gameTitleFor(trainerId) : "TrainerDock";
  const connText = !session
    ? "未启动修改器"
    : !session.ready
      ? "正在挂起修改器…"
      : connected
        ? ("已连接游戏" + (activeCount ? " · 已开 " + activeCount + " 项" : ""))
        : session.gameConnection === "waitingForTrainer"
          ? "检测到游戏，等待挂载"
          : "等待游戏启动";

  // Capsule state
  const dotClass = "ov-dot" + (!session ? "" : connected ? " connected" : " waiting");
  $("ov-cap-dot").className = dotClass;
  $("ov-cap-title").textContent = title;
  const capBadge = $("ov-cap-badge");
  if (activeCount > 0) {
    capBadge.hidden = false;
    capBadge.textContent = "已开 " + activeCount;
  } else {
    capBadge.hidden = true;
  }

  if (collapsed) return;

  // Expanded pod header
  $("ov-head-dot").className = dotClass;
  $("ov-head-title").textContent = session ? title : "悬浮控制舱";
  $("ov-head-sub").textContent = connText;

  // Avoid disrupting active numeric input typing unless forced
  const activeInput = document.activeElement;
  const typingNumber = activeInput?.classList?.contains("ov-num-input");
  const sig = JSON.stringify([
    collapsed,
    trainerId,
    session?.ready,
    session?.gameConnection,
    filterMode,
    searchQuery,
    kbIndex,
    shortcuts,
    [...(pinnedControls.get(trainerId) || [])],
    prefs?.hotkeyBindings?.[trainerId] || [],
    Object.keys(filesByGame).length,
    translatedOptions.size
  ]);
  if (!force && (sig === lastRenderSig || typingNumber)) return;
  lastRenderSig = sig;

  if (!session) {
    renderIdleBody();
    syncWindowHeight();
    return;
  }

  if (shortcuts.length) void ensureTranslations(trainerId, shortcuts);

  const pinnedSet = pinnedControls.get(trainerId) || new Set();
  const smartCount = shortcuts.filter((it) => it.checked === true || pinnedSet.has(JSON.stringify([it.key, it.label]))).length;
  $("ov-toolbar").hidden = shortcuts.length === 0;
  if (shortcuts.length) {
    const pillSpecs = [
      ["smart", "常用/已开" + (smartCount ? " " + smartCount : "")],
      ["all", "全部 " + shortcuts.length],
      ...(activeCount ? [["active", "已开 " + activeCount]] : [])
    ];
    const effective = filterMode === "smart" && !smartCount ? "all" : filterMode;
    $("ov-pills").replaceChildren(...pillSpecs.map(([key, label]) =>
      h("button", {
        type: "button",
        class: "ov-pill" + (effective === key ? " active" : ""),
        onclick: () => {
          filterMode = key;
          kbIndex = -1;
          lastRenderSig = "";
          render(true);
        }
      }, label)
    ));
  }

  const presetCfg = trainerPresets.get(trainerId);
  const presetItems = presetCfg?.items || [];
  $("ov-presets").hidden = !connected || !presetItems.length;
  if (connected && presetItems.length) {
    $("ov-presets").replaceChildren(
      h("span", { style: "font-size:10.5px;color:var(--ov-muted);flex-shrink:0" }, "预设："),
      ...presetItems.map((p) =>
        h("button", {
          type: "button",
          class: "ov-preset-chip",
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
  if (!connected) {
    const exeName = prefs?.gameExecutables?.[trainerId];
    children.push(h("div", "ov-banner",
      h("span", null, connText + "（连接后开关自动解锁）"),
      exeName && session.gameConnection === "waitingForGame"
        ? h("button", {
          type: "button",
          class: "ov-act-btn",
          onclick: () => void invoke("launch_game", { id: trainerId })
        }, "启动游戏")
        : null));
  }

  const visible = visibleControlsFor(trainerId, shortcuts);
  if (kbIndex >= visible.length) kbIndex = visible.length - 1;
  if (!shortcuts.length) {
    children.push(h("div", "ov-empty", h("span", null, session.ready ? "正在读取修改器控件…" : "正在等待修改器初始化…")));
  } else if (!visible.length) {
    children.push(h("div", "ov-empty",
      h("span", null, searchQuery ? "没有匹配「" + searchQuery + "」的功能" : "当前筛选下暂无项目"),
      filterMode !== "all" ? h("button", {
        type: "button",
        class: "ov-act-btn",
        onclick: () => {
          filterMode = "all";
          lastRenderSig = "";
          render(true);
        }
      }, "查看全部 " + shortcuts.length + " 项") : null));
  } else {
    children.push(...visible.map((item, idx) => renderControlRow(trainerId, item, idx, connected)));
  }

  body.replaceChildren(...children);
  syncWindowHeight();
}

async function refreshState(force = false) {
  if (document.hidden && !force) return;
  try {
    const [nextPrefs, nextActive] = await Promise.all([
      prefs ? Promise.resolve(prefs) : invoke("get_settings").catch(() => null),
      invoke("active_panel_session").catch(() => null)
    ]);
    if (nextPrefs) prefs = nextPrefs;
    activeSession = nextActive;
    if (nextActive) {
      const [pInfo, ctrls] = await Promise.all([
        invoke("trainer_panel", { id: nextActive.id }).catch(() => null),
        nextActive.ready ? invoke("trainer_panel_controls", { id: nextActive.id }).catch(() => []) : Promise.resolve([])
      ]);
      panelInfo = pInfo;
      nativeControls = Array.isArray(ctrls) ? ctrls : [];
    } else {
      panelInfo = null;
      nativeControls = [];
      filesByGame = await invoke("local_library").catch(() => ({}));
    }
    render(force);
  } catch {}
}

function syncPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
  if (!document.hidden) {
    pollTimer = setInterval(() => void refreshState(false), 1200);
  }
}

/* ---------------- Wire UI Controls & Events ---------------- */

$("ov-cap-expand").addEventListener("click", async () => {
  busyUntil = Date.now() + 500;
  const st = await invoke("set_overlay_collapsed", { collapsed: false, restoreFocus: false });
  collapsed = Boolean(st?.collapsed);
  lastRenderSig = "";
  await refreshState(true);
});

$("ov-cap-close").addEventListener("click", () => {
  void invoke("hide_overlay", { restoreFocus: true });
});

$("ov-btn-pin").addEventListener("click", () => {
  pinnedOpen = !pinnedOpen;
  try {
    localStorage.setItem("trainerdock.overlayAutoCollapse", pinnedOpen ? "0" : "1");
  } catch {}
  syncPinButton();
  flashHint(pinnedOpen ? "已固定展开面板" : "切回游戏时将自动折叠为胶囊");
});

$("ov-btn-collapse").addEventListener("click", async () => {
  const st = await invoke("set_overlay_collapsed", { collapsed: true, restoreFocus: true });
  collapsed = Boolean(st?.collapsed);
  render(true);
});

$("ov-btn-main").addEventListener("click", () => {
  const id = activeSession?.id ?? null;
  syncChannel?.postMessage({ type: "open-trainer", id });
  void invoke("open_main_from_overlay", { trainerId: id });
});

$("ov-btn-hide").addEventListener("click", () => {
  void invoke("hide_overlay", { restoreFocus: true });
});

$("ov-btn-back").addEventListener("click", async () => {
  if (!pinnedOpen) {
    const st = await invoke("set_overlay_collapsed", { collapsed: true, restoreFocus: true });
    collapsed = Boolean(st?.collapsed);
    render(true);
  } else {
    await invoke("hide_overlay", { restoreFocus: true });
  }
});

$("ov-search").addEventListener("input", (e) => {
  searchQuery = e.target.value.trim();
  kbIndex = -1;
  lastRenderSig = "";
  render(true);
});

window.addEventListener("blur", () => {
  if (!pinnedOpen && !collapsed && Date.now() > busyUntil && !document.hidden) {
    setTimeout(async () => {
      if (!document.hasFocus() && !pinnedOpen && !collapsed && Date.now() > busyUntil) {
        const st = await invoke("set_overlay_collapsed", { collapsed: true, restoreFocus: false }).catch(() => null);
        if (st) {
          collapsed = Boolean(st.collapsed);
          render(true);
        }
      }
    }, 180);
  }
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
    void invoke("hide_overlay", { restoreFocus: true });
    return;
  }
  const inInput = document.activeElement?.tagName === "INPUT";
  if (inInput) return;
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

document.addEventListener("visibilitychange", () => {
  syncPolling();
  if (!document.hidden) {
    reloadSharedStorage();
    prefs = null;
    void refreshState(true);
  }
});

window.addEventListener("storage", () => {
  reloadSharedStorage();
  prefs = null;
  lastRenderSig = "";
  void refreshState(true);
});

syncChannel?.addEventListener("message", () => {
  reloadSharedStorage();
  prefs = null;
  lastRenderSig = "";
  void refreshState(true);
});

if (tauriEvent?.listen) {
  void tauriEvent.listen("overlay:state", ({ payload }) => {
    collapsed = Boolean(payload?.collapsed);
    reloadSharedStorage();
    prefs = null;
    lastRenderSig = "";
    if (payload?.visible) void refreshState(true);
    else render(true);
  });
  void tauriEvent.listen("panel:updated", () => {
    lastRenderSig = "";
    void refreshState(true);
  });
}

(async function init() {
  reloadSharedStorage();
  try {
    const st = await invoke("overlay_status");
    collapsed = Boolean(st?.collapsed);
  } catch {}
  await refreshState(true);
  syncPolling();
})();
