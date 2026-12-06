"use strict";

const lastActionKey = "trainerdock.lastPanelAction";

function recentActionText() {
  try { return localStorage.getItem(lastActionKey) || ""; } catch { return ""; }
}

function describeAction(report) {
  const { trace, checked, pending, error } = report;
  if (error && trace?.dispatch === "notSent") return "重试";
  if (typeof checked === "boolean") return checked ? "已开启" : "已关闭";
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
  try { localStorage.setItem(lastActionKey, lines.join("\n")); } catch {}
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
  }

  function receive(message) {
    const { token, busy } = message;
    clearTimeout(entries.get(token)?.timer);
    const lifetime = busy || message.text === "重试" ? 30000 : 2400;
    const timer = setTimeout(() => { entries.delete(token); repaint(token); }, lifetime);
    entries.set(token, { ...message, timer });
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
      recordPanelAction(context, changes, report);
      publish({ busy: false, text: describeAction(report), checked: report.checked, error: report.error,
        retry: report.error && report.trace?.dispatch === "notSent" ? changes : null });
      return report;
    };
    if (!navigator.locks) return run();
    return navigator.locks.request(token, { ifAvailable: true }, (lock) => lock ? run() : null);
  }

  return {
    apply,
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
