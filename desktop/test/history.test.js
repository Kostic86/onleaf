"use strict";
// Versions of a folder: nothing that was there once may be lost by a restore.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const { AppState } = require("../main/AppState");
const { ProjectSession } = require("../main/project/ProjectSession");
const { History, chunks } = require("../main/project/History");

const user = (by) => ({ id: by, first_name: by });
const DAY = 24 * 60 * 60 * 1000;
let dir, root, session, history;

const open = async () => {
  session = new ProjectSession({
    rootPath: root,
    appState: new AppState(Path.join(dir, "state")),
    trash: async (path) =>
      fs.renameSync(path, Path.join(dir, "trash", Path.basename(path))),
  });
  await session.open();
  history = session.history;
};
const write = (path, text) => {
  fs.mkdirSync(Path.dirname(Path.join(root, path)), { recursive: true });
  fs.writeFileSync(Path.join(root, path), text);
};
const read = (path) => fs.readFileSync(Path.join(root, path), "utf8");
/** Change files, as another program does, and take a version. */
const change = async (files) => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) fs.rmSync(Path.join(root, path));
    else write(path, text);
  }
  await session.tree.rescan();
  history.take();
  return history.versions.at(-1).v;
};

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(Path.join(os.tmpdir(), "history-")));
  root = Path.join(dir, "paper");
  fs.mkdirSync(Path.join(dir, "trash"), { recursive: true });
  write("main.tex", "Eins.\nZwei.\n");
  write("teil/a.tex", "A\n");
  await open();
});
afterEach(async () => {
  await session.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the first version is there at once, and the same again makes none", async () => {
  assert.deepEqual(Object.keys(history.versions[0].files).sort(), [
    "main.tex",
    "teil/a.tex",
  ]);
  history.take();
  assert.equal(history.versions.length, 1);
  assert.ok(!fs.readdirSync(root).includes("history")); // not in the project
  await session.close();
  await open();
  assert.equal(history.versions.length, 1);
});

test("what the view gets: who, what, and how the text differs", async () => {
  const { lines, version } = session.documents.join(
    session.tree.findByPath("main.tex").id,
    undefined,
    "client",
  );
  assert.equal(lines.length, 3);
  session.documents.applyUpdate(
    session.tree.findByPath("main.tex").id,
    { v: version, op: [{ p: 4, i: " neu" }] },
    "client",
  );
  history.take();
  const v = await change({ "b.tex": "B\n", "teil/a.tex": null });
  const { updates, nextBeforeTimestamp } = history.updates({ user });
  assert.equal(nextBeforeTimestamp, undefined);
  assert.deepEqual(
    updates.map(({ fromV, toV, pathnames, project_ops: ops, meta }) => [
      fromV,
      toV,
      pathnames,
      ops.map((op) => Object.keys(op)[0]),
      meta.users.map(({ id }) => id),
    ]),
    [
      [2, 3, [], ["add", "remove"], ["other"]],
      [1, 2, ["main.tex"], [], ["me"]],
      [0, 1, [], ["add", "add"], ["start"]],
    ],
  );
  const diff = history.docDiff(1, v, "main.tex", user);
  assert.deepEqual(
    diff.map(({ u, i, d }) => ({ u, i, d })),
    [
      { u: "Eins", i: undefined, d: undefined },
      { u: undefined, i: " neu", d: undefined },
      { u: ".\nZwei.\n", i: undefined, d: undefined },
    ],
  );
  const removed = history
    .fileDiff(2, 3)
    .find(({ operation }) => operation === "removed");
  assert.deepEqual([removed.pathname, removed.deletedAtV], ["teil/a.tex", 2]);
});

test("pages: each version once, newest first", async () => {
  for (let i = 0; i < 24; i++) await change({ "main.tex": `${i}\n` });
  const seen = [];
  let before;
  do {
    const page = history.updates({ before, user });
    seen.push(...page.updates.map(({ toV }) => toV));
    before = page.nextBeforeTimestamp;
  } while (before !== undefined);
  assert.deepEqual(
    seen,
    Array.from({ length: 25 }, (_, i) => 25 - i),
  );
});

test("renamed: one entry, and no difference in the text", async () => {
  const v = await change({ "teil/a.tex": null, "teil/b.tex": "A\n" });
  const renamed = history
    .fileDiff(1, v)
    .find(({ operation }) => operation === "renamed");
  assert.equal(renamed.newPathname, "teil/b.tex");
  assert.deepEqual(history.docDiff(1, v, "teil/b.tex", user), [{ u: "A\n" }]);
});

test("a file comes back, also into the open editor, and the way back stays", async () => {
  const id = session.tree.findByPath("main.tex").id;
  session.documents.join(id, undefined, "client");
  await change({ "main.tex": "Alles anders.\n" });
  write("main.tex", "Noch nicht gesichert.\n");
  const back = await history.restoreFile(1, "main.tex");
  assert.deepEqual(back, { id, type: "doc" });
  assert.equal(read("main.tex"), "Eins.\nZwei.\n");
  const { lines } = session.documents.join(id, undefined, "client");
  assert.equal(lines.join("\n"), "Eins.\nZwei.\n");
  const { v, origin } = history.versions.at(-1);
  assert.equal(origin.kind, "file-restore");
  await history.restoreFile(v - 1, "main.tex");
  assert.equal(read("main.tex"), "Noch nicht gesichert.\n");
});

test("a deleted file comes back with its folder", async () => {
  await change({ "teil/a.tex": null });
  fs.rmSync(Path.join(root, "teil"), { recursive: true, force: true });
  const { deletedAtV, pathname } = history
    .fileDiff(1, 2)
    .find(({ operation }) => operation === "removed");
  await history.restoreFile(deletedAtV, pathname);
  assert.equal(read("teil/a.tex"), "A\n");
});

test("the whole folder comes back; what is new goes to the Trash", async () => {
  await change({ "main.tex": "x\n", "neu.tex": "N\n", "teil/a.tex": null });
  await history.restoreAll(1);
  assert.deepEqual(fs.readdirSync(root).sort(), ["main.tex", "teil"]);
  assert.equal(read("main.tex"), "Eins.\nZwei.\n");
  assert.equal(read("teil/a.tex"), "A\n");
  assert.ok(fs.existsSync(Path.join(dir, "trash", "neu.tex")));
  await history.restoreAll(2);
  assert.equal(read("neu.tex"), "N\n");
});

test("nothing is restored if a content is missing, or outside the project", async () => {
  await change({ "main.tex": "x\n", "teil/a.tex": "y\n" });
  fs.rmSync(history._object(history.versions[0].files["teil/a.tex"]));
  await assert.rejects(history.restoreAll(1), { status: 404 });
  assert.equal(read("main.tex"), "x\n");
  for (const path of ["../x", "/etc/hosts", "gibtsnicht.tex"]) {
    await assert.rejects(history.restoreFile(1, path), { status: 404 });
  }
  const outside = Path.join(dir, "outside");
  fs.mkdirSync(outside);
  fs.rmSync(Path.join(root, "teil"), { recursive: true });
  fs.symlinkSync(outside, Path.join(root, "teil"));
  await assert.rejects(history.restoreFile(2, "teil/a.tex"), { status: 422 });
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("pictures are kept and come back byte by byte", async () => {
  const picture = Buffer.from([0x89, 0x50, 0, 255, 1]);
  fs.writeFileSync(Path.join(root, "a.png"), picture);
  const v = await change({});
  assert.deepEqual(history.docDiff(0, v, "a.png", user), { binary: true });
  await change({ "a.png": null });
  await history.restoreFile(v, "a.png");
  assert.deepEqual(fs.readFileSync(Path.join(root, "a.png")), picture);
});

test("an old version can be written somewhere else", async () => {
  await change({ "main.tex": "x\n", "teil/a.tex": null });
  const folder = Path.join(dir, "old");
  fs.mkdirSync(folder);
  assert.deepEqual(history.writeTo(folder, 1).sort(), [
    "main.tex",
    "teil/a.tex",
  ]);
  const text = fs.readFileSync(Path.join(folder, "main.tex"), "utf8");
  assert.equal(text, "Eins.\nZwei.\n");
  assert.throws(() => history.writeTo(folder, 0), { status: 404 });
});

test("names stay, and go", async () => {
  const label = history.addLabel(" Eingereicht ", 1, user);
  assert.deepEqual([label.comment, label.version], ["Eingereicht", 1]);
  assert.equal(history.updates({ user }).updates[0].labels.length, 1);
  assert.throws(() => history.addLabel("x", 99, user), { status: 404 });
  assert.throws(() => history.addLabel(" ", 1, user), { status: 400 });
  history.removeLabel(label.id);
  assert.deepEqual(history.labelsFor(user), []);
});

test("old versions are thinned out: named, daily and newest ones stay", async () => {
  await session.close();
  const store = Path.join(dir, "old");
  let now = Date.UTC(2026, 0, 1);
  const make = () =>
    new History({
      dir: store,
      tree: session.tree,
      documents: session.documents,
      now: () => now,
    });
  history = make();
  history.open();
  for (let i = 0; i < 48; i++) {
    now += 30 * 60 * 1000;
    write("main.tex", `${i}\n`);
    history.take();
  }
  const last = history.versions.at(-1).v;
  history.addLabel("Wichtig", 5, user);
  const wanted = history._content(history._stateAt(5).get("main.tex"));
  now += 200 * DAY;
  history = make();
  history.open();
  const left = history.versions.map(({ v }) => v);
  assert.ok(left.length <= 4, String(left));
  assert.ok(left.includes(5) && left.includes(last));
  assert.deepEqual(
    history._content(history._stateAt(5).get("main.tex")),
    wanted,
  );
  // The states of what is left are complete, and what nobody needs is gone.
  assert.ok(history._stateAt(left[0]).has("teil/a.tex"));
  const objects = fs
    .readdirSync(Path.join(store, "objects"), { recursive: true })
    .filter((name) => name.length > 10);
  assert.ok(objects.length <= left.length + 1, String(objects.length));
});

test("a line that was cut off costs only that version", async () => {
  await change({ "main.tex": "x\n" });
  await session.close();
  const list = Path.join(history.dir, "versions.jsonl");
  fs.writeFileSync(list, fs.readFileSync(list, "utf8").slice(0, -9));
  await open();
  assert.deepEqual(
    history.versions.map(({ v }) => v),
    [1, 2],
  );
  assert.equal(
    history._content(history.latest.get("main.tex")).toString(),
    "x\n",
  );
});

test("the pieces give back both texts, whatever was changed", () => {
  const letters = ["a\n", "b\n", "c", "\n", "ä😀", "x "];
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 3000; round++) {
    const text = () =>
      Array.from({ length: random(12) }, () => letters[random(6)]).join("");
    const [before, after] = [text(), text()];
    const pieces = chunks(before, after, {});
    const join = (names) =>
      pieces.map((piece) => names.map((n) => piece[n] ?? "").join("")).join("");
    assert.equal(join(["u", "d"]), before);
    assert.equal(join(["u", "i"]), after);
  }
});
