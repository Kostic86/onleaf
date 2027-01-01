"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const { takeOver } = require("../main/util/formerName");

test("the settings of LocalLeaf move in once, without what is locked", (t) => {
  const root = fs.mkdtempSync(Path.join(os.tmpdir(), "name-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [before, now] = ["LocalLeaf", "Onleaf"].map((n) => Path.join(root, n));
  assert.equal(takeOver(now, before), false); // nobody had the old one
  assert.ok(!fs.existsSync(now));

  fs.mkdirSync(before);
  const old = JSON.stringify({
    overleafKeys: { "https://tex.example.org": "locked" },
    overleafSignedIn: "https://tex.example.org",
    recentFolders: ["/a"],
    claudeChat: true,
  });
  fs.writeFileSync(Path.join(before, "settings.json"), old);
  fs.writeFileSync(Path.join(before, "projects.json"), '{"x":1}');
  assert.equal(takeOver(now, before), true);
  const read = (name) => JSON.parse(fs.readFileSync(Path.join(now, name)));
  assert.deepEqual(read("settings.json"), {
    recentFolders: ["/a"],
    claudeChat: true,
    overleafFirstServer: "https://tex.example.org",
    overleafServer: { origin: "https://tex.example.org", sync: "ok" },
  });
  assert.deepEqual(read("projects.json"), { x: 1 });
  assert.equal(
    fs.readFileSync(Path.join(before, "settings.json"), "utf8"),
    old,
  );

  // What was changed since is not overwritten.
  fs.writeFileSync(Path.join(now, "settings.json"), '{"language":"de"}');
  assert.equal(takeOver(now, before), false);
  assert.deepEqual(read("settings.json"), { language: "de" });
});
