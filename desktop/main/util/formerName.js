"use strict";
const fs = require("node:fs");
const Path = require("node:path");

/**
 * The app was called LocalLeaf. At the first start under its new name it
 * takes over what the old one remembered; the old folder stays as it is.
 * Only what was locked with the old app's entry in the keychain cannot come
 * along: one sign-in is needed. Returns whether something was taken over.
 */
function takeOver(newFolder, oldFolder) {
  const target = Path.join(newFolder, "settings.json");
  const source = Path.join(oldFolder, "settings.json");
  if (fs.existsSync(target) || !fs.existsSync(source)) return false;
  try {
    const settings = JSON.parse(fs.readFileSync(source, "utf8"));
    // The address of the first server is otherwise found through the keys.
    settings.overleafFirstServer ??=
      Object.keys(settings.overleafKeys ?? {})[0] ?? null;
    if (settings.overleafFirstServer) {
      settings.overleafServer ??= {
        origin: settings.overleafFirstServer,
        sync: "ok",
      };
    }
    delete settings.overleafKeys;
    delete settings.overleafSignedIn;
    fs.mkdirSync(newFolder, { recursive: true });
    const projects = Path.join(oldFolder, "projects.json");
    if (fs.existsSync(projects)) {
      fs.copyFileSync(projects, Path.join(newFolder, "projects.json"));
    }
    fs.writeFileSync(target, JSON.stringify(settings, null, 2));
    return true;
  } catch {
    return false; // it starts like a new one
  }
}

module.exports = { takeOver };
