"use strict";
const { execFileSync } = require("node:child_process");
for (const file of ["ui/aliases.js", "ui/game-titles.js", "ui/control-categories.js", "ui/switch-feedback.js", "ui/game-launch.js", "ui/app.js", "ui/overlay.js"]) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}
