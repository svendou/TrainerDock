"use strict";
const { execFileSync } = require("node:child_process");
for (const file of ["ui/aliases.js", "ui/app.js"]) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}
