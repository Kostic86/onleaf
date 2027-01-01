"use strict";
const fs = require("node:fs");
const Path = require("node:path");

/** Does a path lead to something in this folder, whatever links it has? */
function isInside(rootPath, absPath) {
  try {
    const root = fs.realpathSync(rootPath);
    let path = absPath;
    // What does not exist yet will be created in its folder; a link to
    // nowhere does exist.
    while (!fs.lstatSync(path, { throwIfNoEntry: false })) {
      path = Path.dirname(path);
    }
    const real = fs.realpathSync(path);
    return real === root || real.startsWith(root + Path.sep);
  } catch {
    return false;
  }
}

module.exports = { isInside };
