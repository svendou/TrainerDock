"use strict";

// Run the shipped webviews against deterministic trainer IPC fixtures on Windows Edge.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { chromium } = require("playwright-core");
const { test } = require("node:test");

const ui = path.resolve(__dirname, "../ui");
const origin = "http://127.0.0.1:47881";
const controls = [
  { key: "F1", label: "恢复能量" },
  { key: "F2", label: "无限体力", checked: false, enabled: true, value: null },
  { key: "F3", label: "编辑物品数量", checked: null, enabled: true, value: "10" },
  { key: "Shift+F1", label: "编辑生命上限", checked: false, enabled: true, switchable: true, value: "100000" }
];

test("main and overlay handle shortcut, switch and numeric trainers", async (t) => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  t.after(() => browser.close());
  for (const control of controls) {
    await t.test(control.label, async () => {
      const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
      try {
        await checkTrainer(context, { ...control });
      } finally {
        await context.close();
      }
    });
  }
});

async function checkTrainer(context, row) {
  const trainer = { id: 42, title: "样例游戏", platforms: [], options: 1 };
  const session = { id: 42, instanceId: 101, key: "test-version", rootId: "test-root",
    fileName: "样例游戏 v1.2 Trainer.exe", ready: true, background: true,
    gameConnection: "connected", shortcuts: [{ key: row.key, label: row.label }] };
  const legacy = row.enabled === undefined;
  const numeric = row.value != null && row.checked === null;
  const adjustable = row.value != null && row.switchable === true;
  const switching = typeof row.checked === "boolean";
  let running = !legacy;
  let transparency = 16;
  const backups = { directory: "TrainerDock/games/42", gameLinked: true, settings: null, snapshots: [] };
  const extra = numeric ? { ...row, key: "F4", label: "编辑材料数量" } : null;
  const requests = [];
  const overlayRequests = [];
  let reply;
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    const file = url.pathname.slice(1);
    if (url.origin !== origin || !/^[a-zA-Z0-9_.-]+$/.test(file) || file.startsWith(".") || !fs.existsSync(path.join(ui, file))) return route.abort();
    await route.fulfill({ path: path.join(ui, file) });
  });
  await context.exposeBinding("fixtureInvoke", async (_, cmd, args) => {
    switch (cmd) {
      case "get_settings": return { version: "test-client", options: { overlayEnabled: true, overlayTransparency: transparency }, gameExecutables: { 42: "game.exe" } };
      case "save_options":
        transparency = args.options.overlayTransparency;
        return { version: "test-client", options: args.options, gameExecutables: { 42: "game.exe" } };
      case "save_status": return backups;
      case "choose_save_directory":
        backups.settings = { directory: "Example/Saved/SaveGames", autoBackup: false };
        return backups;
      case "create_save_backup":
        backups.snapshots = [{ version: 1, kind: "manual", created: 1, bytes: 84, note: args.note }];
        return backups;
      case "set_auto_save_backup":
        backups.settings.autoBackup = args.enabled;
        return backups;
      case "restore_save_backup":
        assert.equal(args.version, 1);
        backups.snapshots.unshift({ version: 2, kind: "beforeRestore", created: 2, bytes: 86, note: "恢复 v0001 前" });
        return backups;
      case "active_panel_session": return running ? session : null;
      case "trainer_panel": return { session, hostElevated: true, numLock: true };
      case "trainer_panel_controls": return legacy ? [] : extra ? [row, extra] : [row];
      case "details": return { trainer, options: [], history: [] };
      case "search": case "homepage": return { trainers: [], page: 1, hasNext: false };
      case "overlay_status": return { visible: true, collapsed: false, orbOffset: [0, 0] };
      case "open_main_from_overlay":
        overlayRequests.push({ cmd, args });
        return null;
      case "set_overlay_collapsed":
        overlayRequests.push({ cmd, args });
        return { visible: true, collapsed: args.collapsed, orbOffset: [0, 0] };
      case "local_library": return {};
      case "missing_files": case "running_processes": case "scan_games": case "translate_options": return [];
      case "defender_status": return {};
      case "apply_trainer_panel_control": case "trigger_trainer_panel_shortcut": {
        assert.equal(cmd, legacy ? "trigger_trainer_panel_shortcut" : "apply_trainer_panel_control");
        assert.equal(args.instanceId, session.instanceId);
        assert.equal(args.detailed, true);
        requests.push(args);
        return new Promise(resolve => { reply = resolve; });
      }
      default: return null;
    }
  });
  await context.addInitScript(() => {
    localStorage.setItem("trainerdock.overlayAutoCollapse", "0");
    window.__TAURI__ = { core: { invoke: (cmd, args = {}) => window.fixtureInvoke(cmd, args) },
      event: { listen: async () => () => {} } };
  });
  const main = await context.newPage();
  const overlay = await context.newPage();
  const game = await context.newPage();
  await Promise.all([main.goto(origin + "/index.html"), overlay.goto(origin + "/overlay.html")]);
  if (legacy) {
    const about = main.locator("#btn-about");
    const card = main.locator("#sidebar-live-pod");
    await main.setViewportSize({ width: 1024, height: 640 });
    for (const collapsed of [false, true]) {
      if (collapsed) await main.locator("#btn-collapse").click();
      await card.waitFor({ state: "hidden" });
      const idle = await about.boundingBox();
      const settings = await main.locator('[data-tab="settings"]').boundingBox();
      assert.ok(idle.y >= settings.y + settings.height && idle.y - settings.y - settings.height <= 4);
      running = true;
      await main.evaluate(() => refreshActiveSession());
      await card.waitFor();
      assert.deepEqual(await about.boundingBox(), idle);
      assert.ok((await card.boundingBox()).y > idle.y + idle.height);
      running = false;
      await main.evaluate(() => refreshActiveSession());
      await card.waitFor({ state: "hidden" });
      assert.deepEqual(await about.boundingBox(), idle);
    }
    await about.click();
    await main.getByRole("button", { name: "反馈问题" }).waitFor();
    await main.evaluate(() => closeModal());
    running = true;
  }
  await main.evaluate(trainer => openDetails(trainer, null, "panel"), trainer);
  const rowIn = page => page.locator(".trainer-shortcut, .ov-row").filter({ hasText: row.label });
  const mainButton = rowIn(main).locator("[data-switch-operation]");
  const overlayButton = rowIn(overlay).locator("[data-switch-operation]");
  await Promise.all([mainButton.waitFor(), overlayButton.waitFor()]);
  for (const [page, button, peer, source] of [
    [main, mainButton, overlayButton, "主面板"], [overlay, overlayButton, mainButton, "悬浮窗"]
  ]) {
    const previous = requests.length;
    const input = rowIn(page).locator(".trainer-number, .ov-num-input");
    if (numeric || (adjustable && !row.checked)) await input.fill(String(51 + previous));
    await button.evaluate(el => { el.click(); el.click(); });
    await peer.page().waitForFunction(() => document.querySelector('[data-switch-operation][aria-busy="true"]'));
    await peer.evaluate(el => el.click());
    assert.equal(requests.length, previous + 1);
    const args = requests.at(-1);
    if (numeric || (adjustable && !row.checked)) assert.equal(args.value, String(51 + previous));
    if (switching) assert.equal(args.checked, !row.checked);
    await game.bringToFront();
    const trace = { dispatch: "sent", value: args.value !== undefined ? "已读回请求数值" : null };
    if (args.value !== undefined) row.value = args.value;
    if (switching) row.checked = args.checked;
    reply({ checked: row.checked ?? null, pending: false, value: row.value ?? null, trace });
    await page.bringToFront();
    for (const view of [main, overlay]) {
      await view.waitForFunction(({ switching, checked }) => {
        const el = document.querySelector("[data-switch-operation]");
        return el?.getAttribute("aria-busy") === "false" && (switching
          ? el.getAttribute("aria-checked") === String(checked) : el.textContent === "已发送");
      }, { switching, checked: row.checked });
    }
    const diagnostic = await main.evaluate(() => recentActionText());
    for (const part of ["test-client", session.fileName, row.label, source, "指令：已发送"]) assert.ok(diagnostic.includes(part), diagnostic);
    assert.equal(requests.length, previous + 1);
  }

  if (adjustable) {
    assert.deepEqual(requests.map(({checked, value}) => [checked, value]), [[true, "51"], [false, undefined]]);
    assert.equal(await mainButton.getAttribute("role"), "switch");
    assert.equal(await overlayButton.getAttribute("role"), "switch");
    return;
  }

  if (!numeric) {
    // Verify a late result is neither painted nor actionable in the next session.
    await mainButton.click();
    await main.waitForFunction(() => document.querySelector('[aria-busy="true"]'));
    session.instanceId++;
    await Promise.all([overlay.evaluate(() => refreshState()), main.evaluate(() => refreshTrainerPanel(selection))]);
    reply({ error: "旧会话结果", trace: { dispatch: "notSent" } });
    await main.waitForFunction(() => recentActionText().includes("旧会话结果"));
    for (const button of [mainButton, overlayButton]) {
      assert.ok(!(await button.textContent()).includes("重试"));
      assert.notEqual(await button.getAttribute("data-feedback"), "重试");
      assert.equal(await button.getAttribute("aria-busy"), "false");
    }
    return;
  }
  const input = rowIn(overlay).locator(".ov-num-input");
  await input.fill("777");
  await overlayButton.click();
  await overlay.waitForFunction(() => document.querySelector('[aria-busy="true"]'));
  reply({ error: "焦点未就绪", trace: { value: "已读回请求数值", dispatch: "notSent" } });
  await overlay.getByText("重试", { exact: true }).waitFor();
  assert.equal(await input.inputValue(), "777");
  await main.evaluate(() => openDiagnostics());
  await main.getByText("复制最近一次操作", { exact: true }).click();
  const copied = await main.evaluate(() => navigator.clipboard.readText());
  for (const part of ["777","指令：未发送","焦点未就绪"]) assert.ok(copied.includes(part), copied);
  await main.evaluate(() => closeModal());
  const extraRow = overlay.locator(".ov-row").filter({ hasText: extra.label });
  await extraRow.locator(".ov-num-input").fill("321");
  await extraRow.locator("[data-switch-operation]").click();
  await overlay.waitForFunction(() => document.querySelector('[aria-busy="true"]'));
  reply({ error: "连接尚未恢复", trace: { dispatch: "uncertain" } });
  await extraRow.getByText("未确认", { exact: true }).waitFor();

  const firstCopy = rowIn(overlay).getByRole("button", { name: "复制本次操作" });
  await firstCopy.click();
  await firstCopy.filter({ hasText: "已复制" }).waitFor();
  assert.match(await overlay.evaluate(() => navigator.clipboard.readText()), /编辑物品数量[\s\S]*777[\s\S]*焦点未就绪/);
  const secondCopy = extraRow.getByRole("button", { name: "复制本次操作" });
  await secondCopy.click();
  await secondCopy.filter({ hasText: "已复制" }).waitFor();
  assert.match(await overlay.evaluate(() => navigator.clipboard.readText()), /编辑材料数量[\s\S]*321[\s\S]*连接尚未恢复/);

  await overlayButton.click();
  await overlay.waitForFunction(() => document.querySelector('[aria-busy="true"]'));
  assert.equal(requests.at(-1).value,"777");
  // Simulate switching back to the game and a replacement trainer before the old reply.
  await game.bringToFront();
  session.instanceId++;
  await Promise.all([overlay.evaluate(() => refreshState()), main.evaluate(() => refreshTrainerPanel(selection))]);
  reply({ error: "旧修改器已退出", trace: { dispatch: "uncertain" } });
  await overlay.bringToFront();
  await overlay.waitForFunction(() => recentActionText().includes("旧修改器已退出"));
  assert.equal(await overlayButton.textContent(), "应用");
  assert.equal(await mainButton.textContent(), "应用");
  assert.equal(await input.inputValue(), row.value);
  assert.equal(await overlay.getByRole("button", { name: "复制本次操作" }).count(), 0);

  const filter = (label) => overlay.getByRole("button", { name: label });
  const firstGame = session.id;
  await filter("资源物品").click();
  session.id++;
  session.instanceId++;
  await overlay.evaluate(() => refreshState());
  const otherGame = filter("数值倍率");
  await otherGame.click();
  session.id = firstGame;
  session.instanceId++;
  await overlay.evaluate(() => refreshState());
  assert.equal(await filter("资源物品").getAttribute("aria-pressed"), "true");
  await overlay.reload();
  await overlay.waitForFunction(() => document.querySelector('.ov-pill[aria-pressed="true"]')?.textContent === "资源物品");
  session.id++;
  session.instanceId++;
  await overlay.evaluate(() => refreshState());
  assert.equal(await otherGame.getAttribute("aria-pressed"), "true");

  // Model the native window boundary with room to move the pointer outside it.
  await overlay.addStyleTag({ content: "#ov-root { width: 344px; height: 420px }" });
  await overlay.bringToFront();
  await filter(/^全部/).click();
  const openMain = overlay.getByRole("button", { name: "打开主窗口" });
  assert.equal(await overlay.locator(".ov-footer").getByRole("button").count(), 1);
  assert.equal(await overlay.locator(".ov-header").getByRole("button").count(), 1);
  await openMain.click();
  assert.deepEqual(overlayRequests.shift(), { cmd: "open_main_from_overlay", args: { trainerId: session.id } });
  await input.fill("314");
  await overlay.mouse.move(410, 460);
  assert.equal(await overlay.locator("#ov-btn-pin").getAttribute("aria-pressed"), "true");
  await overlay.waitForTimeout(550);
  assert.equal(await overlay.locator("#ov-pod").isVisible(), true);
  assert.equal(overlayRequests.length, 0);

  await overlay.locator("#ov-btn-pin").click();
  await input.fill("315");
  assert.equal(await input.evaluate(el => el === document.activeElement), true);
  await overlay.mouse.move(410, 460);
  await overlay.locator("#ov-pod").waitFor({ state: "hidden" });
  assert.deepEqual(overlayRequests.shift(), { cmd: "set_overlay_collapsed", args: { collapsed: true, restoreFocus: true } });
  await overlay.locator("#ov-orb").click();
  await input.waitFor();
  assert.equal(await input.inputValue(), "315");

  await main.locator('[data-detail-tab="saves"]').click();
  await main.getByRole("button", { name: "选择目录" }).click();
  await main.getByRole("button", { name: "新建备份" }).click();
  await main.getByRole("textbox", { name: "备份备注" }).fill("Boss 前");
  await main.getByRole("button", { name: "创建备份" }).click();
  await main.getByText("v0001 · Boss 前", { exact: true }).waitFor();
  await main.locator(".save-auto-row label.switch").click();
  await main.waitForFunction(() => selection.saves?.settings.autoBackup === true);
  await main.getByRole("button", { name: "恢复", exact: true }).click();
  await main.getByRole("button", { name: "恢复存档", exact: true }).click();
  await main.getByText("恢复前保护", { exact: true }).waitFor();

  await main.locator('[data-tab="settings"]').click();
  const slider = main.getByRole("slider", { name: "悬浮窗透明度" });
  await slider.fill("25");
  await main.waitForFunction(() => prefs.options.overlayTransparency === 25);
  await overlay.waitForFunction(() => document.getElementById("ov-pod").style.getPropertyValue("--ov-panel-opacity") === "0.75");
  assert.equal(await overlay.locator("#ov-pod").evaluate(el => Number(getComputedStyle(el).opacity)), 1);
}
