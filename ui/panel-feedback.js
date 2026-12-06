"use strict";

const lastActionKey = "trainerdock.lastPanelAction";

function recentActionText() {
  try { return localStorage.getItem(lastActionKey) || ""; } catch { return ""; }
}

function describeAction(report) {
  const { trace, checked, pending, error } = report;
  if (error && trace?.dispatch === "notSent") return "重试";
  if (typeof checked === "boolean") return checked ? "已开启" : "已关闭";
  if (pending) return "未确认";
  if (trace?.dispatch === "sent") return "已发送";
  if (!error && !pending && report.value != null) return "已写入";
  return "未确认";
}

function recordPanelAction(context, changes, report) {
  const dispatch = { sent: "已发送", uncertain: "结果未确认", notSent: "未发送" };
  const lines = [
    "时间：" + new Date().toLocaleString("zh-CN"),
    "TrainerDock：" + (context.version || "未知版本"),
    "入口：" + context.source,
    "游戏：" + context.game,
    "修改器：" + (context.session.fileName || "未知文件"),
    "版本标识：" + context.session.key,
    "功能：" + context.name + "（" + context.key + "）",
    "数值：" + (changes.value == null ? "不涉及" : changes.value + " · " + (report.trace?.value || (report.trace ? "未写入" : "未知"))),
    "指令：" + (dispatch[report.trace?.dispatch] || "未知"),
    "状态回读：" + (typeof report.checked === "boolean" ? (report.checked ? "已开启" : "已关闭") :
      typeof changes.checked === "boolean" ? "未确认" : "不涉及")
  ];
  if (report.error) lines.push("详情：" + report.error);
  const text = lines.join("\n");
  try { localStorage.setItem(lastActionKey, text); } catch {}
  return text;
}

// Both panels share the same button feedback and lock per running trainer and control.
function createPanelFeedback(channel, onResult) {
  const entries = new Map();
  const keyFor = (id, instanceId, field) => JSON.stringify([id, instanceId, field]);

  function paint(node, token) {
    const entry = entries.get(token);
    const isSwitch = node.getAttribute("role") === "switch";
    const text = entry?.busy ? "处理中" : entry?.text;
    node.setAttribute("aria-busy", String(Boolean(entry?.busy)));
    node.title = entry?.error || text || node.dataset.restTitle;
    if (isSwitch) {
      // A confirmed switch already shows its state through its thumb position.
      node.dataset.feedback = entry?.busy || typeof entry?.checked === "boolean" ? "" : text || "";
    } else {
      node.textContent = text || node.dataset.restLabel;
    }
  }

  function repaint(token) {
    for (const node of document.querySelectorAll("[data-switch-operation]")) {
      if (node.dataset.switchOperation === token) paint(node, token);
    }
    for (const copy of document.querySelectorAll("[data-panel-copy]")) {
      if (copy.dataset.panelCopy === token) paintCopy(copy, token);
    }
  }

  function paintCopy(button, token) {
    button.hidden = !entries.get(token)?.diagnostic;
    button.textContent = "复制";
    button.title = "复制本次操作";
  }

  function copyButton(id, instanceId, field) {
    const token = keyFor(id, instanceId, field);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "panel-action-copy";
    button.dataset.panelCopy = token;
    button.setAttribute("aria-label", "复制本次操作");
    button.setAttribute("aria-live", "polite");
    button.onclick = async () => {
      const entry = entries.get(token);
      if (!entry?.diagnostic) return;
      try {
        await navigator.clipboard.writeText(entry.diagnostic);
        if (entries.get(token) === entry) button.textContent = "已复制";
      } catch {
        if (entries.get(token) === entry) button.textContent = "复制失败";
      }
    };
    paintCopy(button, token);
    return button;
  }

  function receive(message) {
    const { token, busy } = message;
    clearTimeout(entries.get(token)?.timer);
    // Clear transient feedback while keeping this operation's details on the row.
    const entry = { ...message };
    entry.timer = setTimeout(() => {
      if (entry.diagnostic) {
        entry.text = entry.error = entry.retry = null;
      } else {
        entries.delete(token);
      }
      repaint(token);
    }, busy || message.retry ? 30000 : 2400);
    entries.set(token, entry);
    if (entries.size > 150) {
      for (const [key, entry] of entries) {
        if (entry.busy || key === token) continue;
        clearTimeout(entry.timer);
        entries.delete(key);
        repaint(key);
        break;
      }
    }
    repaint(token);
    if (!busy && typeof message.checked === "boolean") onResult(message);
  }

  channel?.addEventListener("message", ({ data }) => {
    if (data?.type === "panel-feedback") receive(data);
  });

  async function apply(id, instanceId, field, context, changes, send) {
    const token = keyFor(id, instanceId, field);
    function publish(state) {
      const msg = { type: "panel-feedback", token, id, instanceId, field, ...state };
      receive(msg);
      channel?.postMessage(msg);
    }
    const run = async () => {
      if (entries.get(token)?.busy) return null;
      publish({ busy: true });
      let report;
      try {
        report = await send();
      } catch (error) {
        // IPC can fail after dispatch. Its rejection does not prove a safe retry.
        report = { error: String(error) };
      }
      const text = describeAction(report);
      const recent = recordPanelAction(context, changes, report);
      const diagnostic = report.error || report.pending || text === "未确认" ? recent : null;
      publish({ busy: false, text, checked: report.checked, error: report.error, diagnostic,
        retry: report.error && report.trace?.dispatch === "notSent" ? changes : null });
      return report;
    };
    if (!navigator.locks) return run();
    return navigator.locks.request(token, { ifAvailable: true }, (lock) => lock ? run() : null);
  }

  return {
    apply,
    copyButton,
    bind(node, id, instanceId, field) {
      const token = keyFor(id, instanceId, field);
      node.dataset.restLabel = node.textContent;
      node.dataset.restTitle = node.title;
      node.dataset.switchOperation = token;
      node.setAttribute("aria-live", "polite");
      paint(node, token);
    },
    retry(id, instanceId, field) { return entries.get(keyFor(id, instanceId, field))?.retry; },
    busy(id, instanceId, field) { return Boolean(entries.get(keyFor(id, instanceId, field))?.busy); }
  };
}
