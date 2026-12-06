"use strict";

// Both webviews display the same operation against the same running trainer.
function createSwitchFeedback(channel, onResult) {
  const waiting = new Map();
  const keyFor = (id, instanceId, field) => JSON.stringify([id, instanceId, field]);

  function receive(message) {
    const { token, busy } = message;
    clearTimeout(waiting.get(token));
    if (busy) {
      waiting.set(token, setTimeout(() => receive({ token, busy: false }), 30000));
    } else {
      waiting.delete(token);
    }
    for (const node of document.querySelectorAll("[data-switch-operation]")) {
      if (node.dataset.switchOperation === token) paint(node, token);
    }
    if (!busy && typeof message.checked === "boolean") onResult(message);
  }

  function paint(node, token) {
    const busy = waiting.has(token);
    node.dataset.switchOperation = token;
    node.setAttribute("aria-busy", String(busy));
    if (busy) node.title = "正在确认开关状态";
    else node.removeAttribute("title");
  }

  channel?.addEventListener("message", ({ data }) => {
    if (data?.type === "switch-feedback") receive(data);
  });

  async function apply(id, instanceId, field, send) {
    const token = keyFor(id, instanceId, field);
    const publish = (busy, checked) => {
      const msg = { type: "switch-feedback", token, id, instanceId, field, busy, checked };
      receive(msg);
      channel?.postMessage(msg);
    };
    const run = async () => {
      if (waiting.has(token)) return null;
      publish(true);
      let checked;
      try {
        const result = await send();
        if (!result.pending) checked = result.checked;
        return result;
      } finally {
        publish(false, checked);
      }
    };
    // Two views can click before either receives the other's broadcast.
    if (!navigator.locks) return run();
    return navigator.locks.request(token, { ifAvailable: true }, (lock) => lock ? run() : null);
  }

  return {
    apply,
    bind(node, id, instanceId, field) { paint(node, keyFor(id, instanceId, field)); },
    busy(id, instanceId, field) { return waiting.has(keyFor(id, instanceId, field)); }
  };
}
