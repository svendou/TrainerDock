"use strict";
const { execFileSync } = require("node:child_process");
for (const file of ["ui/aliases.js", "ui/game-titles.js", "ui/control-categories.js", "ui/panel-feedback.js", "ui/game-launch.js", "ui/app.js", "ui/overlay.js"]) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}

// The Windows release uses Edge, the same Chromium engine as the app's WebView2.
if (process.platform === "win32") {
  execFileSync(process.execPath, ["--test", "scripts/test-panel.cjs"], { stdio: "inherit" });
}
