"use strict";

// Both windows use the same recovery controls, including after the panel is repainted.
const gameLaunchAttempts = new Map();

function paintGameLaunch(id) {
  for (const node of document.querySelectorAll('[data-game-launch="' + id + '"]')) {
    node.replaceChildren(...gameLaunchContent(id, node.dataset.compact === "true"));
  }
}

function clearGameLaunch(id) {
  if (gameLaunchAttempts.delete(id)) paintGameLaunch(id);
}

async function launchGame(id) {
  const previous = gameLaunchAttempts.get(id);
  if (previous?.busy) return;
  const attempt = { busy: true };
  gameLaunchAttempts.set(id, attempt);
  paintGameLaunch(id);
  try {
    await invoke("launch_game", { id });
    if (gameLaunchAttempts.get(id) !== attempt) return;
    attempt.waiting = true;
    // Steam may accept a launch before Windows reports the game process.
    setTimeout(() => {
      if (gameLaunchAttempts.get(id) === attempt) {
        attempt.busy = false;
        paintGameLaunch(id);
      }
    }, 10000);
  } catch (error) {
    if (gameLaunchAttempts.get(id) !== attempt) return;
    attempt.busy = false;
    attempt.error = String(error);
  }
  paintGameLaunch(id);
}

async function chooseLaunchGame(id) {
  const attempt = gameLaunchAttempts.get(id);
  if (!attempt || attempt.busy) return;
  attempt.busy = true;
  paintGameLaunch(id);
  try {
    prefs = await invoke("choose_game_executable", { id, reset: false });
    syncChannel?.postMessage({ type: "settings-changed" });
  } catch (error) {
    attempt.error = String(error);
  } finally {
    attempt.busy = false;
    paintGameLaunch(id);
  }
}

function gameLaunchContent(id, compact) {
  const attempt = gameLaunchAttempts.get(id);
  let label = "启动游戏";
  if (attempt?.error || attempt?.waiting) label = "重试启动游戏";
  if (attempt?.busy && !attempt.error) label = attempt.waiting ? "等待游戏启动…" : "正在启动游戏…";
  const makeButton = (text, primary, run) => h("button", {
    class: compact ? "ov-act-btn" : "btn btn-sm btn-" + (primary ? "primary" : "secondary"),
    type: "button", disabled: Boolean(attempt?.busy),
    onclick: (event) => { event.stopPropagation(); void run(id); }
  }, text);
  const buttons = [makeButton(label, true, launchGame)];
  if (attempt?.error || (attempt?.waiting && !attempt.busy)) {
    const message = attempt.error
      ? "修改器仍在运行，游戏启动失败。" + attempt.error
      : "暂未检测到游戏进程。若游戏正在加载，请继续等待。";
    buttons.unshift(h("span", { class: "game-launch-error", role: "status" }, message));
    buttons.push(makeButton("重新选择游戏程序", false, chooseLaunchGame));
  }
  return buttons;
}

function gameLaunchActions(id, compact = false) {
  return h("div", {
    class: "game-launch-actions", "data-game-launch": String(id), "data-compact": String(compact)
  }, ...gameLaunchContent(id, compact));
}
