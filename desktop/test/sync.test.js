"use strict";
// Tests of the sync with an Overleaf server, against test/fakeOverleaf.js.
const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");

const { AppState } = require("../main/AppState");
const { ProjectSession } = require("../main/project/ProjectSession");
const { OverleafClient } = require("../main/sync/OverleafClient");
const { ProjectSync, SYNC_DIR } = require("../main/sync/ProjectSync");
const { buildEdits, decide, mergeTexts } = require("../main/sync/merge");
const { ServerView } = require("../main/sync/ServerView");
const { diffToOp } = require("../main/project/Documents");
const otText = require("../main/util/vendor").requireVendored(
  "sharejs/text.js",
);
const { FakeOverleaf, PROJECT_ID, KEY } = require("./fakeOverleaf");

const MAIN = "Eins\n\nZwei\n\nDrei\n\ndoppelt\n\ndoppelt\n\nEnde\n";

let server, dir, answers, asked, client;

async function setUp(files) {
  server = await new FakeOverleaf(files).start();
  dir = fs.realpathSync(
    fs.mkdtempSync(Path.join(os.tmpdir(), "localleaf-sync-")),
  );
  ProjectSync.link(dir, { id: PROJECT_ID, name: "Paper" });
  answers = { conflict: "skip", delete: false };
  asked = { conflicts: [], deletes: [] };
  client = new OverleafClient({
    serverUrl: server.url,
    key: KEY,
    wait: async () => {},
  });
}

function makeSync(options = {}) {
  return new ProjectSync({
    rootPath: dir,
    client,
    resolveConflict: async (conflict) => {
      asked.conflicts.push(conflict);
      return answers.conflict;
    },
    confirmDelete: async (request) => {
      asked.deletes.push(request);
      return answers.delete === true ? "delete" : answers.delete || "later";
    },
    ...options,
  });
}

const sync = (options) => makeSync(options).sync();
const read = (path) => fs.readFileSync(Path.join(dir, path), "utf8");
const exists = (path) => fs.existsSync(Path.join(dir, path));
function write(path, content) {
  fs.mkdirSync(Path.dirname(Path.join(dir, path)), { recursive: true });
  fs.writeFileSync(Path.join(dir, path), content);
}
/** Contents of all backups as strings. */
function backups() {
  const root = Path.join(dir, SYNC_DIR, "backup");
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      fs.readFileSync(Path.join(entry.parentPath, entry.name), "utf8"),
    );
}

afterEach(() => {
  server?.stop();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  server = dir = null;
});

describe("sync", () => {
  beforeEach(async () => {
    await setUp({
      "main.tex": MAIN,
      "bilder/a.png": Buffer.from([0x89, 0, 1, 2]),
    });
    await sync();
  });

  test("the first sync downloads everything, a second one does nothing", async () => {
    assert.equal(read("main.tex"), MAIN);
    assert.deepEqual(
      [...fs.readFileSync(Path.join(dir, "bilder/a.png"))],
      [0x89, 0, 1, 2],
    );
    server.calls = [];
    const result = await sync();
    assert.deepEqual(
      server.calls.map((c) => c.name),
      ["list_history", "list_files", "get_download_link"],
    );
    assert.deepEqual(
      [result.pulled, result.pushed, result.errors],
      [[], [], []],
    );
  });

  test("changed on the server only: taken over; no copy of what the server had", async () => {
    server.set("main.tex", MAIN.replace("Zwei", "Zwei (Clara)"));
    assert.deepEqual((await sync()).pulled, ["main.tex"]);
    assert.match(read("main.tex"), /Zwei \(Clara\)/);
    assert.deepEqual(backups(), []);
  });

  test("changed on the Mac only: sent with edit_file, never write_file", async () => {
    write("main.tex", MAIN.replace("Zwei", "Zwei offline"));
    server.calls = [];
    assert.deepEqual((await sync()).pushed, ["main.tex"]);
    assert.equal(server.text("main.tex"), MAIN.replace("Zwei", "Zwei offline"));
    assert.ok(!server.calls.some((c) => c.name === "write_file"));
  });

  test("changed on both sides at different places: both changes survive", async () => {
    write("main.tex", MAIN.replace("Eins", "Eins offline"));
    server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
    assert.deepEqual((await sync()).merged, ["main.tex"]);
    const both = MAIN.replace("Eins", "Eins offline").replace(
      "Ende",
      "Ende (Clara)",
    );
    assert.equal(read("main.tex"), both);
    assert.equal(server.text("main.tex"), both);
  });

  test("a co-author types while the change is being sent: nothing is lost", async () => {
    write("main.tex", MAIN.replace("Eins", "Eins offline"));
    let typed = false;
    server.before = (name) => {
      if (typed || (name !== "edit_file" && name !== "write_file")) return;
      typed = true;
      server.set(
        "main.tex",
        server.text("main.tex").replace("Ende", "Ende (Clara)"),
      );
    };
    await sync();
    assert.ok(typed);
    const both = MAIN.replace("Eins", "Eins offline").replace(
      "Ende",
      "Ende (Clara)",
    );
    assert.equal(server.text("main.tex"), both);
    assert.equal(read("main.tex"), both);
  });

  test("a co-author changes the same place while it is being sent: asks", async () => {
    write("main.tex", MAIN.replace("Zwei", "Zwei offline"));
    let typed = false;
    server.before = (name) => {
      if (typed || name !== "edit_file") return;
      typed = true;
      server.set("main.tex", MAIN.replace("Zwei", "Zwei (Clara)"));
    };
    await sync();
    assert.equal(asked.conflicts.length, 1);
    assert.match(server.text("main.tex"), /Zwei \(Clara\)/);
    assert.match(read("main.tex"), /Zwei offline/);
  });

  test("conflict, skip: both sides stay as they are", async () => {
    write("main.tex", MAIN.replace("Zwei", "A"));
    server.set("main.tex", MAIN.replace("Zwei", "B"));
    const result = await sync();
    assert.deepEqual(result.open, ["main.tex"]);
    assert.equal(read("main.tex"), MAIN.replace("Zwei", "A"));
    assert.equal(server.text("main.tex"), MAIN.replace("Zwei", "B"));
  });

  for (const [choice, winner, loser] of [
    ["mine", "A", "B"],
    ["theirs", "B", "A"],
  ]) {
    test(`conflict, ${choice}: the other version is in the backup`, async () => {
      write("main.tex", MAIN.replace("Zwei", "A"));
      server.set("main.tex", MAIN.replace("Zwei", "B"));
      answers.conflict = choice;
      await sync();
      assert.equal(read("main.tex"), MAIN.replace("Zwei", winner));
      assert.equal(server.text("main.tex"), MAIN.replace("Zwei", winner));
      assert.ok(backups().includes(MAIN.replace("Zwei", loser)));
    });
  }

  for (const [choice, kept] of [
    ["mine", "A"],
    ["theirs", "B"],
  ]) {
    test(`conflict, ${choice}: decides the place only, other changes stay`, async () => {
      write(
        "main.tex",
        MAIN.replace("Zwei", "A").replace("Eins", "Eins offline"),
      );
      server.set(
        "main.tex",
        MAIN.replace("Zwei", "B").replace("Ende", "Ende (Clara)"),
      );
      answers.conflict = choice;
      const result = await sync();
      assert.deepEqual(asked.conflicts[0].places, [{ mine: "A", theirs: "B" }]);
      const expected = MAIN.replace("Zwei", kept)
        .replace("Eins", "Eins offline")
        .replace("Ende", "Ende (Clara)");
      assert.equal(read("main.tex"), expected);
      assert.equal(server.text("main.tex"), expected);
      assert.deepEqual(result.open, []);
      assert.ok(backups().some((text) => text.includes("\nA\n")));
      assert.ok(backups().some((text) => text.includes("\nB\n")));
    });
  }

  test("conflict, markers: only sent once they are resolved", async () => {
    write("main.tex", MAIN.replace("Zwei", "A"));
    server.set("main.tex", MAIN.replace("Zwei", "B"));
    answers.conflict = "markers";
    await sync();
    assert.match(
      read("main.tex"),
      /<<<<<<< Mac\nA\n=======\nB\n>>>>>>> Overleaf/,
    );
    assert.equal((await sync()).errors.length, 1);
    // also when the server moves on meanwhile and a merge would be clean
    server.set("main.tex", MAIN.replace("Zwei", "B").replace("Ende", "Ende!"));
    await sync();
    assert.ok(!server.text("main.tex").includes("<<<<<<<"));
    write("main.tex", MAIN.replace("Zwei", "A und B"));
    await sync();
    const done = MAIN.replace("Zwei", "A und B").replace("Ende", "Ende!");
    assert.equal(server.text("main.tex"), done);
    assert.equal(read("main.tex"), done);
  });

  test("binary file changed on both sides: asks, without markers", async () => {
    write("bilder/a.png", Buffer.from([0x89, 0, 7]));
    server.set("bilder/a.png", Buffer.from([0x89, 0, 8]));
    await sync();
    assert.deepEqual(
      asked.conflicts.map((c) => [c.path, c.places]),
      [["bilder/a.png", null]],
    );
  });

  test("changed binary file is uploaded", async () => {
    write("bilder/a.png", Buffer.from([0x89, 0, 7]));
    assert.deepEqual((await sync()).pushed, ["bilder/a.png"]);
    assert.deepEqual([...server.files.get("bilder/a.png")], [0x89, 0, 7]);
  });

  test("new files travel both ways; an umlaut stored in two parts is one name", async () => {
    write("kapitel/U\u0308ber.tex", "neu\n");
    server.set("Größe.tex", "auch neu\n");
    await sync();
    assert.equal(server.text("kapitel/\u00dcber.tex"), "neu\n");
    assert.equal(read("Größe.tex"), "auch neu\n");
    const result = await sync();
    assert.deepEqual([result.pulled, result.pushed, result.open], [[], [], []]);
    assert.equal(server.files.size, 4);
  });

  test("deletions happen only after a yes, in both directions", async () => {
    fs.rmSync(Path.join(dir, "bilder/a.png"));
    server.remove("main.tex");
    server.set("rest.tex", "x");
    write("rest.tex", "x");
    await sync();
    assert.deepEqual(
      asked.deletes.map((d) => [d.side, d.paths]),
      [
        ["local", ["main.tex"]],
        ["remote", ["bilder/a.png"]],
      ],
    );
    assert.ok(exists("main.tex") && server.files.has("bilder/a.png"));
    answers.delete = true;
    await sync();
    assert.ok(!exists("main.tex") && !server.files.has("bilder/a.png"));
    assert.ok(backups().includes(MAIN));
  });

  test("deleted here, changed there (and the reverse): a conflict, no deletion", async () => {
    fs.rmSync(Path.join(dir, "main.tex"));
    server.set("main.tex", "neu von Clara\n");
    write("bilder/a.png", Buffer.from([0x89, 0, 7]));
    server.remove("bilder/a.png");
    answers.delete = true;
    await sync();
    assert.equal(asked.deletes.length, 0);
    assert.equal(asked.conflicts.length, 2);
    assert.equal(server.text("main.tex"), "neu von Clara\n");
    assert.ok(exists("bilder/a.png"));
  });

  test("an empty server or an empty folder deletes nothing", async () => {
    const files = server.files;
    answers.delete = true;
    server.files = new Map();
    server.types = new Map();
    await assert.rejects(sync(), /empty/);
    assert.equal(read("main.tex"), MAIN);
    server.files = files;
    server.types = new Map([
      ["main.tex", "doc"],
      ["bilder/a.png", "file"],
    ]);
    fs.rmSync(Path.join(dir, "main.tex"));
    fs.rmSync(Path.join(dir, "bilder"), { recursive: true });
    await assert.rejects(sync(), /empty/);
    assert.equal(server.files.size, 2);
  });

  test("a file missing in the download is an error, not a deletion", async () => {
    answers.delete = true;
    server.files.delete("main.tex"); // still listed
    const result = await sync();
    assert.equal(result.errors[0].path, "main.tex");
    assert.equal(read("main.tex"), MAIN);
  });

  test("connection lost in the middle: the next sync finishes the job", async () => {
    write("main.tex", MAIN.replace("Eins", "Eins offline"));
    write("zwei.tex", "neu\n");
    server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
    const original = server.tool.bind(server);
    // applied on the server, but the answer never arrives
    server.tool = (name, args) => {
      const answer = original(name, args);
      if (name === "edit_file") throw new Error("DROP");
      return answer;
    };
    await assert.rejects(sync(), { kind: "offline" });
    server.tool = original;
    await sync();
    const both = MAIN.replace("Eins", "Eins offline").replace(
      "Ende",
      "Ende (Clara)",
    );
    assert.equal(server.text("main.tex"), both);
    assert.equal(read("main.tex"), both);
    assert.equal(server.text("zwei.tex"), "neu\n");
    assert.equal(asked.conflicts.length, 0);
  });

  test("typing on the Mac during the sync is not overwritten", async () => {
    server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
    const task = makeSync();
    const writeLocal = task._writeLocal.bind(task);
    let first = true;
    task._writeLocal = (file, content) => {
      if (first) {
        first = false;
        write("main.tex", MAIN.replace("Eins", "Eins getippt"));
      }
      return writeLocal(file, content);
    };
    await task.sync();
    const both = MAIN.replace("Eins", "Eins getippt").replace(
      "Ende",
      "Ende (Clara)",
    );
    assert.equal(read("main.tex"), both);
    assert.equal(server.text("main.tex"), both);
  });

  test("Windows line endings stay on the Mac and do not count as a change", async () => {
    write("main.tex", MAIN.replace(/\n/g, "\r\n"));
    assert.deepEqual((await sync()).pushed, []);
    server.set("main.tex", MAIN.replace("Ende", "Ende!"));
    await sync();
    assert.equal(
      read("main.tex"),
      MAIN.replace("Ende", "Ende!").replace(/\n/g, "\r\n"),
    );
  });

  test("emptying and filling a document", async () => {
    write("main.tex", "");
    await sync();
    assert.equal(server.text("main.tex"), "");
    write("main.tex", "wieder da\n");
    await sync();
    assert.equal(server.text("main.tex"), "wieder da\n");
  });

  test("unsafe and hidden paths from the server are never written", async () => {
    for (const path of [
      "../boese.tex",
      "/tmp/boese.tex",
      "a/../../boese.tex",
      ".overleaf-sync/state.json",
      "build/x.tex",
    ]) {
      server.set(path, "boese");
    }
    const result = await sync();
    assert.equal(result.skipped.length, 5);
    assert.ok(!fs.existsSync(Path.join(dir, "..", "boese.tex")));
    assert.ok(!exists("build/x.tex"));
    assert.equal(ProjectSync.readLink(dir).projectId, PROJECT_ID);
  });

  test("a link to another folder is neither followed nor taken for a deletion", async () => {
    const outside = fs.mkdtempSync(
      Path.join(os.tmpdir(), "localleaf-outside-"),
    );
    try {
      fs.renameSync(
        Path.join(dir, "bilder/a.png"),
        Path.join(outside, "a.png"),
      );
      fs.rmdirSync(Path.join(dir, "bilder"));
      fs.symlinkSync(outside, Path.join(dir, "bilder"));
      server.set("bilder/b.png", Buffer.from([1, 0, 2]));
      answers.delete = true;
      const result = await sync();
      assert.ok(server.files.has("bilder/a.png"));
      assert.deepEqual(fs.readdirSync(outside), ["a.png"]);
      assert.equal(result.errors[0].path, "bilder/b.png");
    } finally {
      fs.rmSync(outside, { recursive: true });
    }
  });

  test("names that differ only in case do not overwrite each other", async () => {
    server.set("Main.tex", "andere Datei");
    const result = await sync();
    assert.equal(result.skipped.length, 1);
    assert.equal(read("main.tex"), MAIN);
  });

  test("read-only project: local changes stay local", async () => {
    server.access = "readOnly";
    write("main.tex", "meins\n");
    server.calls = [];
    assert.deepEqual((await sync()).open, ["main.tex"]);
    assert.ok(
      !server.calls.some((c) => /edit|write|upload|delete/.test(c.name)),
    );
  });

  test("waits when the server limits the number of calls", async () => {
    write("main.tex", MAIN + "mehr\n");
    let refusals = 2;
    server.before = (name) => {
      if (name === "edit_file" && refusals-- > 0) {
        throw new Error(
          "Too many requests: this key may make 60 calls per minute. Try again in 7 seconds. ",
        );
      }
    };
    await sync();
    assert.equal(server.text("main.tex"), MAIN + "mehr\n");
  });

  test("a wrong key is reported as such and does not appear in the message", async () => {
    client.key = "olmcp_falsch";
    await assert.rejects(
      sync(),
      (error) => error.kind === "auth" && !error.message.includes("olmcp_"),
    );
  });

  test("links to another host are not followed", async () => {
    const original = server.tool.bind(server);
    server.tool = (name, args) =>
      name === "get_download_link"
        ? "http://example.org/zip"
        : original(name, args);
    await assert.rejects(sync(), /another address/);
  });

  test("an open editor sees what the sync wrote", async () => {
    const root = fs.mkdtempSync(Path.join(os.tmpdir(), "localleaf-state-"));
    const session = new ProjectSession({
      rootPath: dir,
      appState: new AppState(root),
    });
    try {
      await session.open();
      const events = [];
      const { clientId, joinProjectResponse } = session.connectClient(
        (name, args) => events.push({ name, args }),
      );
      const doc = joinProjectResponse.project.rootFolder[0].docs.find(
        (d) => d.name === "main.tex",
      );
      await session.handleSocketEvent(clientId, "joinDoc", [doc._id, {}]);
      server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
      await sync({
        onLocalWrite: () => session.documents.checkExternalChanges(),
      });
      const update = events.find((e) => e.name === "otUpdateApplied");
      assert.ok(JSON.stringify(update.args).includes("(Clara)"));
    } finally {
      await session.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // ---- found by the review of 2026-12-31

  test("a later round does not overwrite the backup of an earlier one", async () => {
    write("main.tex", MAIN.replace("Zwei", "MEIN TEXT"));
    server.set("main.tex", MAIN.replace("Zwei", "CLARA"));
    write("neu.tex", "neu\n");
    answers.conflict = "theirs";
    server.before = (name, args) => {
      if (name === "write_file" && args.path === "neu.tex") {
        server.set("main.tex", MAIN.replace("Zwei", "CLARA 2"));
      }
    };
    await sync();
    assert.match(read("main.tex"), /CLARA 2/);
    assert.ok(backups().some((text) => text.includes("MEIN TEXT")));
  });

  test("merging needs no git: a Mac without Xcode tools has none", async () => {
    write("main.tex", MAIN.replace("Eins", "Eins offline"));
    server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
    const { PATH } = process.env;
    process.env.PATH = "/nonexistent";
    try {
      assert.deepEqual((await sync()).errors, []);
    } finally {
      process.env.PATH = PATH;
    }
    const both = MAIN.replace("Eins", "Eins offline").replace(
      "Ende",
      "Ende (Clara)",
    );
    assert.equal(read("main.tex"), both);
    assert.equal(server.text("main.tex"), both);
  });

  for (const name of ["base", "sent", "backup"]) {
    test(`a folder from somebody else: ${name} is a link, nothing is written there`, async () => {
      await sync();
      const outside = fs.mkdtempSync(Path.join(os.tmpdir(), "outside-"));
      fs.writeFileSync(Path.join(outside, "mine.plist"), "mine");
      const link = Path.join(dir, SYNC_DIR, name);
      fs.rmSync(link, { recursive: true, force: true });
      fs.symlinkSync(outside, link);
      server.set("evil.plist", "evil");
      server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
      write("main.tex", MAIN.replace("Eins", "Eins offline"));
      await sync().catch(() => {});
      assert.deepEqual(fs.readdirSync(outside), ["mine.plist"]);
      fs.rmSync(outside, { recursive: true });
    });
  }

  test("a build folder in other letters is not taken from the server", async () => {
    server.set("Build/main.pdf", "from the server");
    await sync();
    assert.equal(exists("Build/main.pdf"), false);
  });

  test("a file that somebody created a moment ago is not overwritten", async () => {
    const view = new ServerView(client, PROJECT_ID);
    await sync({ view });
    write("neu.tex", "von mir\n");
    await view.poll(); // as AutoSync does; counts as fresh for a second
    server.set("neu.tex", "von Clara\n");
    await sync({ view });
    assert.equal(server.text("neu.tex"), "von Clara\n");
    assert.equal(asked.conflicts.length, 1);
  });

  test("a lost edit is still noticed when new files follow it", async () => {
    write("main.tex", MAIN.replace("Eins", "Eins offline"));
    write("z1.tex", "eins\n");
    write("z2.tex", "zwei\n");
    const original = server.tool.bind(server);
    let lost = false;
    server.tool = (name, args) => {
      if (name !== "edit_file" || lost) return original(name, args);
      lost = true;
      return "Applied";
    };
    await sync();
    assert.ok(lost);
    assert.match(read("main.tex"), /Eins offline/);
    assert.match(server.text("main.tex"), /Eins offline/);
  });

  test("a file that is edited while the question is open is not deleted", async () => {
    fs.rmSync(Path.join(dir, "main.tex"));
    await sync({
      confirmDelete: async () => {
        server.set("main.tex", MAIN + "Clara schreibt weiter\n");
        return "delete";
      },
    });
    assert.match(server.text("main.tex"), /Clara schreibt weiter/);
    assert.equal(asked.conflicts.length, 1);
  });

  test("whole-file writes do not replace what appeared since the download", async () => {
    server.set("leer.tex", "");
    await sync();
    write("leer.tex", "meins\n");
    write("intro.tex", "meins\n");
    write("bilder/a.png", Buffer.from([0x89, 0, 7]));
    const theirs = {
      "leer.tex": "Clara\n",
      "intro.tex": "Clara\n",
      "bilder/a.png": Buffer.from([0x89, 0, 8]),
    };
    let calls = 0;
    const download = client.download.bind(client);
    client.download = async (id) => {
      const files = await download(id);
      if (++calls === 1) {
        for (const [path, content] of Object.entries(theirs))
          server.set(path, content);
      }
      return files;
    };
    await sync();
    for (const [path, content] of Object.entries(theirs)) {
      assert.deepEqual(server.files.get(path), Buffer.from(content), path);
    }
    assert.equal(asked.conflicts.length, 3);
  });

  test("characters Overleaf cannot store are named, nothing is sent", async () => {
    write("main.tex", MAIN.replace("Zwei", "Zwei \u{1D53D}"));
    const result = await sync();
    assert.match(result.errors[0].message, /3/);
    assert.match(result.errors[0].message, /\u{1D53D}/u);
    assert.equal(server.text("main.tex"), MAIN);
  });

  test("a folder that becomes a file, on either side, does not block the rest", async () => {
    answers.delete = true;
    fs.rmSync(Path.join(dir, "bilder"), { recursive: true });
    write("bilder", "jetzt eine Datei\n");
    write("main.tex", MAIN + "mehr\n");
    await sync();
    assert.equal(server.text("main.tex"), MAIN + "mehr\n");
    assert.equal(server.text("bilder"), "jetzt eine Datei\n");
    server.remove("bilder");
    server.set("bilder/neu.tex", "wieder ein Ordner\n");
    await sync();
    const result = await sync();
    assert.deepEqual(result.errors, []);
    assert.equal(read("bilder/neu.tex"), "wieder ein Ordner\n");
  });

  test("renaming only upper and lower case deletes nothing and is reported", async () => {
    answers.delete = true;
    fs.renameSync(Path.join(dir, "main.tex"), Path.join(dir, "Main.tex"));
    write("Main.tex", MAIN.replace("Zwei", "Zwei offline"));
    const result = await sync();
    assert.equal(asked.deletes.length, 0);
    assert.deepEqual([...server.files.keys()].sort(), [
      "bilder/a.png",
      "main.tex",
    ]);
    assert.match(server.text("main.tex"), /Zwei offline/);
    assert.ok(result.skipped.some(({ hidden }) => !hidden));
    assert.deepEqual(
      fs.readdirSync(dir).filter((n) => /main/i.test(n)),
      ["Main.tex"],
    );
  });

  test("file types that Overleaf refuses stay on the Mac without an error", async () => {
    for (const path of [
      "main.log",
      "entwurf.docx",
      ".gitignore",
      "main.synctex.gz",
    ])
      write(path, "x");
    const result = await sync();
    assert.deepEqual([result.errors, result.pushed, result.open], [[], [], []]);
  });

  for (const [what, prepare, check] of [
    ["deleted", () => fs.rmSync(Path.join(dir, "main.tex")), "main.tex"],
    ["written", () => write("neu.tex", "meins\n"), "neu.tex"],
  ]) {
    test(`a file is not ${what} on an old state after waiting for the call limit`, async () => {
      prepare();
      answers.delete = true;
      let refused = false;
      server.before = (name) => {
        if (refused || !/^(delete_file|write_file)$/.test(name)) return;
        refused = true;
        throw new Error(
          "this key may make 60 calls per minute. Try again in 56 seconds.",
        );
      };
      client.wait = async () =>
        server.set(check, "Clara, waehrend gewartet wird\n");
      await sync();
      assert.ok(refused);
      assert.equal(server.text(check), "Clara, waehrend gewartet wird\n");
      assert.equal(asked.conflicts.length, 1);
    });
  }

  test("a slow download does not count as a fresh state", async () => {
    write("bilder/a.png", Buffer.from([0x89, 0, 7]));
    const download = client.download.bind(client);
    let first = true;
    client.download = async (id) => {
      const files = await download(id);
      if (first) {
        first = false;
        server.set("bilder/a.png", Buffer.from([0x89, 0, 8]));
        await new Promise((done) => setTimeout(done, 80));
      }
      return files;
    };
    await sync();
    assert.deepEqual([...server.files.get("bilder/a.png")], [0x89, 0, 8]);
  });

  test("refused file types are listed, also in capitals", async () => {
    write("Scan.DOCX", "x");
    const result = await sync();
    assert.deepEqual(result.errors, []);
    assert.deepEqual(
      result.skipped.map(({ path, hidden }) => [path, hidden]),
      [["Scan.DOCX", true]],
    );
  });

  test("a file waits while the server still has a folder of that name", async () => {
    fs.rmSync(Path.join(dir, "bilder"), { recursive: true });
    write("bilder", "jetzt eine Datei\n");
    const result = await sync(); // deletion answered with no
    assert.match(result.errors[0].message, /folder/);
    assert.ok(!server.files.has("bilder"));
  });

  test("a new data file with an emoji is uploaded as it is", async () => {
    write("daten.csv", "a;\u{1F600}\n");
    assert.deepEqual((await sync()).errors, []);
    assert.equal(server.text("daten.csv"), "a;\u{1F600}\n");
  });

  test("renamed but not sendable: the old file stays on the server", async () => {
    answers.delete = true;
    fs.renameSync(Path.join(dir, "main.tex"), Path.join(dir, "eins.tex"));
    write("eins.tex", MAIN + "\u{1F600}\n");
    const result = await sync();
    assert.equal(server.text("main.tex"), MAIN);
    assert.deepEqual(result.open, ["main.tex"]);
  });

  test("new files go into the server's folder, whatever its case here", async () => {
    fs.renameSync(Path.join(dir, "bilder"), Path.join(dir, "Bilder"));
    write("Bilder/neu.tex", "neu\n");
    await sync();
    assert.equal(server.text("bilder/neu.tex"), "neu\n");
  });

  // ---- automatic sync, review of 2026-12-31

  test("typing on in the same line while a merge is sent is no conflict", async () => {
    write("main.tex", MAIN.replace("Eins", "Eins. Berta"));
    server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
    server.before = (name) => {
      if (name === "edit_file" && !read("main.tex").includes("weiter")) {
        write("main.tex", MAIN.replace("Eins", "Eins. Berta weiter"));
      }
    };
    await sync();
    const both = MAIN.replace("Eins", "Eins. Berta weiter").replace(
      "Ende",
      "Ende (Clara)",
    );
    assert.equal(asked.conflicts.length, 0);
    assert.equal(read("main.tex"), both);
    assert.equal(server.text("main.tex"), both);
  });

  for (const [what, later] of [
    ["typed on", "Eins. Zwei."],
    ["taken back", "Eins"],
  ]) {
    test(`answer lost, then ${what}: no conflict with oneself`, async () => {
      write("main.tex", MAIN.replace("Eins", "Eins."));
      const original = server.tool.bind(server);
      server.tool = (name, args) => {
        const answer = original(name, args);
        if (name === "edit_file") throw new Error("DROP");
        return answer;
      };
      await assert.rejects(sync(), { kind: "offline" });
      server.tool = original;
      write("main.tex", MAIN.replace("Eins", later));
      await sync();
      assert.equal(asked.conflicts.length, 0);
      assert.equal(server.text("main.tex"), MAIN.replace("Eins", later));
      assert.equal(read("main.tex"), MAIN.replace("Eins", later));
      assert.ok(!exists(`${SYNC_DIR}/sent/server`));
    });
  }

  test("an answered deletion can also bring the file back", async () => {
    fs.rmSync(Path.join(dir, "bilder/a.png"));
    server.set("rest.tex", "x\n");
    await sync();
    server.remove("rest.tex");
    answers.delete = "restore";
    await sync();
    assert.ok(exists("bilder/a.png") && server.files.has("bilder/a.png"));
    assert.equal(server.text("rest.tex"), "x\n");
    assert.ok(exists("rest.tex"));
  });

  test("read-only project: the online version can be taken", async () => {
    server.access = "readOnly";
    write("main.tex", MAIN.replace("Zwei", "A"));
    server.set("main.tex", MAIN.replace("Zwei", "B"));
    answers.conflict = "theirs";
    await sync();
    assert.equal(read("main.tex"), MAIN.replace("Zwei", "B"));
  });

  test("with a known project only edited documents are read again", async () => {
    const view = new ServerView(client, PROJECT_ID);
    await sync({ view });
    const names = () => server.calls.splice(0).map((c) => c.name);
    names();
    server.set("main.tex", MAIN.replace("Ende", "Ende (Clara) \u00e4"));
    await sync({ view });
    assert.deepEqual(names(), ["list_history", "read_file"]);
    assert.equal(read("main.tex"), MAIN.replace("Ende", "Ende (Clara) \u00e4"));
    write("main.tex", MAIN);
    await sync({ view });
    assert.deepEqual(names(), [
      "list_history",
      "edit_file",
      "list_history",
      "read_file",
    ]);
    // everything else needs the whole project
    server.set("neu, mit Komma.tex", "neu\n");
    await sync({ view });
    assert.ok(names().includes("get_download_link"));
    server.set("neu, mit Komma.tex", "geaendert\n");
    await sync({ view });
    assert.ok(names().includes("get_download_link"));
    assert.equal(read("neu, mit Komma.tex"), "geaendert\n");
    server.remove("neu, mit Komma.tex");
    answers.delete = true;
    await sync({ view });
    assert.ok(!exists("neu, mit Komma.tex"));
    for (let i = 0; i < 30; i++) server.set("main.tex", `${MAIN}${i}\n`);
    await sync({ view });
    assert.equal(read("main.tex"), `${MAIN}29\n`);
  });

  for (const [what, delay] of [
    ["history", { lag: 1 }],
    ["text", { oldReads: 2 }],
    ["history and text", { lag: 2, oldReads: 3 }],
  ]) {
    test(`the server's ${what} lags behind what was sent: nothing comes back`, async () => {
      const view = new ServerView(client, PROJECT_ID);
      await sync({ view });
      write("main.tex", MAIN.replace("Zwei", "Zwei neu geschrieben"));
      server.before = (name) => {
        if (name === "edit_file") Object.assign(server, delay);
      };
      const result = await sync({ view });
      server.before = () => {};
      assert.equal(
        read("main.tex"),
        MAIN.replace("Zwei", "Zwei neu geschrieben"),
      );
      assert.equal(server.text("main.tex"), read("main.tex"));
      assert.deepEqual([result.pulled, result.open], [[], []]);
    });
  }

  test("a change that the server confirmed but lost is sent again", async () => {
    const view = new ServerView(client, PROJECT_ID);
    await sync({ view });
    write("main.tex", MAIN.replace("Zwei", "Zwei neu"));
    const original = server.tool.bind(server);
    let lost = false;
    server.tool = (name, args) => {
      if (name !== "edit_file" || lost) return original(name, args);
      lost = true;
      return "Applied";
    };
    await sync({ view });
    assert.ok(lost);
    assert.equal(read("main.tex"), MAIN.replace("Zwei", "Zwei neu"));
    assert.equal(server.text("main.tex"), read("main.tex"));
  });

  for (const [what, answer] of [
    [
      "refused",
      () => {
        throw new Error("Internal error: 502");
      },
    ],
    ["confirmed but lost", () => "Applied"],
  ]) {
    test(`a merge that is ${what} does not undo the co-author's change`, async () => {
      const view = new ServerView(client, PROJECT_ID);
      await sync({ view });
      write("main.tex", MAIN.replace("Eins", "Eins offline"));
      server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
      const original = server.tool.bind(server);
      let first = true;
      server.tool = (name, args) => {
        if (name !== "edit_file" || !first) return original(name, args);
        first = false;
        write("main.tex", MAIN.replace("Eins", "Eins offline weiter"));
        return answer();
      };
      await sync({ view });
      await sync({ view });
      const both = MAIN.replace("Eins", "Eins offline weiter").replace(
        "Ende",
        "Ende (Clara)",
      );
      assert.equal(server.text("main.tex"), both);
      assert.equal(read("main.tex"), both);
    });
  }

  test("lost while the co-author types elsewhere: not taken for arrived", async () => {
    const view = new ServerView(client, PROJECT_ID);
    await sync({ view });
    write("main.tex", MAIN.replace("Eins", "Eins offline"));
    const original = server.tool.bind(server);
    let first = true;
    server.tool = (name, args) => {
      if (name !== "edit_file" || !first) return original(name, args);
      first = false;
      server.set("main.tex", MAIN.replace("Ende", "Ende (Clara)"));
      return "Applied";
    };
    await sync({ view });
    const both = MAIN.replace("Eins", "Eins offline").replace(
      "Ende",
      "Ende (Clara)",
    );
    assert.equal(read("main.tex"), both);
    assert.equal(server.text("main.tex"), both);
  });

  test("a new file is known at once, also when the history lags", async () => {
    const view = new ServerView(client, PROJECT_ID);
    await sync({ view });
    write("neu.tex", "neu\n");
    server.before = (name) => {
      if (name === "write_file") server.lag = 1;
    };
    const result = await sync({ view });
    assert.deepEqual([result.open, asked.deletes], [[], []]);
    assert.ok(exists("neu.tex"));
  });

  test("online chosen, answer lost: the own version is in the backup", async () => {
    write("main.tex", MAIN.replace("Zwei", "BERTA").replace("Eins", "Eins!"));
    server.set("main.tex", MAIN.replace("Zwei", "CLARA"));
    answers.conflict = "theirs";
    const original = server.tool.bind(server);
    server.tool = (name, args) => {
      const answer = original(name, args);
      if (name === "edit_file") throw new Error("DROP");
      return answer;
    };
    await assert.rejects(sync(), { kind: "offline" });
    server.tool = original;
    await sync();
    assert.match(read("main.tex"), /CLARA/);
    assert.ok(backups().some((text) => text.includes("BERTA")));
  });
});

describe("changes from outside in the open editor", () => {
  test("text typed between two changed places stays where it is", () => {
    const old = "Eins.\n\nBerta schreibt hier\n\nZwei.\n";
    const op = diffToOp(
      old,
      "Clara EINS.\n\nBerta schreibt hier\n\nClara ZWEI.\n",
    );
    const typed = [{ p: old.indexOf(" hier") + 5, i: " WEITER" }];
    const result = otText.apply(
      otText.apply(old, op),
      otText.transform(typed, op, "left"),
    );
    assert.equal(
      result,
      "Clara EINS.\n\nBerta schreibt hier WEITER\n\nClara ZWEI.\n",
    );
  });

  test("random texts arrive exactly, also without a line break at the end", () => {
    let seed = 11;
    const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const text = () =>
      Array.from(
        { length: random(12) },
        () => ["a", "b\n", "\n", "ü", "\u{1F600}", "\u{1F601}"][random(6)],
      ).join("");
    for (let i = 0; i < 3000; i++) {
      const [from, to] = [text(), text()];
      const op = diffToOp(from, to);
      assert.equal(op.length ? otText.apply(from, op) : from, to);
    }
  });
});

describe("merge", () => {
  test("decide covers every combination", () => {
    const [a, b, c] = ["a", "b", "c"].map((x) => Buffer.from(x));
    const cases = [
      [a, a, a, "none"],
      [null, null, null, "none"],
      [a, b, b, "settled"],
      [a, null, null, "settled"],
      [a, a, b, "pull"],
      [null, null, a, "pull"],
      [a, b, a, "push"],
      [null, a, null, "push"],
      [a, b, c, "merge"],
      [null, a, b, "conflict"],
      [a, a, null, "delete-local"],
      [a, null, a, "delete-remote"],
      [a, b, null, "conflict"],
      [a, null, b, "conflict"],
    ];
    for (const [base, local, remote, expected] of cases) {
      assert.equal(decide(base, local, remote), expected);
    }
  });

  test("buildEdits: random texts with many equal lines arrive exactly", async () => {
    await setUp({});
    let seed = 7;
    const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
    let small = 0;
    for (let i = 0; i < 3000; i++) {
      const lines = Array.from(
        { length: 1 + random(25) },
        () => ["", "a", "aa", "b", "ü"][random(5)],
      );
      const changed = [...lines];
      for (let k = random(4); k >= 0; k--) {
        changed.splice(
          random(changed.length + 1),
          random(3),
          ...["a", "neu", ""].slice(random(3)),
        );
      }
      const [oldText, newText] = [lines.join("\n"), changed.join("\n")];
      if (oldText === "" || oldText === newText) continue;
      const edits = buildEdits(oldText, newText);
      server.set("t.tex", oldText);
      server.tool("edit_file", { path: "t.tex", edits });
      assert.equal(server.text("t.tex"), newText);
      if (edits[0].old_text !== oldText) small++;
    }
    assert.ok(small > 300, `only ${small} were smaller than the whole text`);
  });

  test("buildEdits: two far-apart changes stay two small edits", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `Zeile ${i}.`);
    const changed = [...lines];
    changed[10] = "neu";
    changed.splice(400, 1);
    const edits = buildEdits(lines.join("\n"), changed.join("\n"));
    assert.equal(edits.length, 2);
    assert.ok(JSON.stringify(edits).length < 300);
  });

  test("merging the same change twice is not a conflict", async () => {
    assert.deepEqual(await mergeTexts("a\nb\n", "a\nc\n", "a\nc\n"), {
      text: "a\nc\n",
      conflicts: false,
    });
  });
});
