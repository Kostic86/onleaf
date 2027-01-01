"use strict";
/*
 * A short record of what the app did, for the case that something does not
 * work on a Mac that is far away: Help > Show Log. No texts, no names of
 * projects, no keys; only steps, states and error messages.
 */
const fs = require("node:fs");
const Path = require("node:path");

const MAX_BYTES = 512 * 1024;
let file = null;

function startLog(folder, version) {
  try {
    fs.mkdirSync(folder, { recursive: true });
    file = Path.join(folder, "main.log");
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) {
      fs.renameSync(file, Path.join(folder, "main.old.log"));
    }
    log(
      "start",
      `${version}, macOS ${process.getSystemVersion?.() ?? "?"}, ${process.arch}`,
    );
  } catch {
    file = null; // the app works without it
  }
}

function log(what, detail = "") {
  if (!file) return;
  const text = String(detail?.stack ?? detail)
    .replace(/olmcp_\w+/g, "…")
    .replace(/\/Users\/[^/\s]+/g, "~")
    .slice(0, 1500);
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${what} ${text}\n`);
  } catch {
    // a full disk must not stop anything
  }
}

const logFile = () => file;

module.exports = { startLog, log, logFile };
