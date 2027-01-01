"use strict";
// What the live page showed goes into the folder: nothing that somebody else
// wrote may be lost by that, and nothing may arrive twice.
const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const Path = require("node:path");

const load = Module._load;
Module._load = (name, ...rest) =>
  name === "electron"
    ? { BrowserWindow: { getFocusedWindow: () => null }, dialog: {} }
    : load(name, ...rest);
const { SyncController } = require("../main/sync/SyncController");
Module._load = load;
const { FakeOverleaf, PROJECT_ID, KEY } = require("./fakeOverleaf");
const { FolderHost } = require("../main/live/FolderHost");
const { OverleafClient } = require("../main/sync/OverleafClient");
const { ProjectSync, SYNC_DIR } = require("../main/sync/ProjectSync");

let server, dir, folders, host, blocked, copies;

beforeEach(async () => {
  server = await new FakeOverleaf({ "a.tex": "Zeile\n" }).start();
  dir = fs.realpathSync(fs.mkdtempSync(Path.join(os.tmpdir(), "host-")));
  ProjectSync.link(dir, { id: PROJECT_ID, name: "x", server: server.url });
  blocked = false;
  copies = [];
  folders = new SyncController({
    sessions: new Map(),
    projectWindows: new Map(),
    sendCommand: () => {},
    appState: { store: { get: () => undefined, set: () => {} } },
    live: {
      server: { origin: server.url },
      t: (key) => key,
      blocksSync: () => blocked,
      retry: () => {},
    },
  });
  const client = new OverleafClient({ serverUrl: server.url, key: KEY });
  folders.client = () => client;
  Object.defineProperty(folders, "hasKey", { value: true });
  host = new FolderHost({
    rootPath: dir,
    projectId: PROJECT_ID,
    folders,
    onCopy: (name, file) => copies.push([name, fs.readFileSync(file, "utf8")]),
  });
  await folders.syncSilently(dir);
});

afterEach(() => {
  server.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = (path) => fs.readFileSync(Path.join(dir, path), "utf8");

describe("handing over the page's text", () => {
  test("the folder is ahead in the same line: no word of it is lost", async () => {
    server.set("a.tex", "Zeile C19 C21\n");
    await folders.syncSilently(dir);
    const agreed = await host.commonText("a.tex", "Zeile C19\n", "Zeile\n");
    assert.equal(agreed, "Zeile\n"); // the page has not seen C21
    await host.handOver("a.tex", "Zeile C19\n", agreed);
    const { attention } = await folders.syncSilently(dir);
    assert.ok(attention || /C21/.test(read("a.tex")));
    assert.match(server.text("a.tex"), /C21/);
  });

  test("a page that was just opened and lags behind deletes nothing", async () => {
    server.set("a.tex", "Zeile CLARA\n");
    await folders.syncSilently(dir);
    await host.handOver("a.tex", "Zeile\n", null);
    const { attention } = await folders.syncSilently(dir);
    assert.equal(server.text("a.tex"), "Zeile CLARA\n");
    assert.ok(attention);
    const [time] = fs.readdirSync(Path.join(dir, SYNC_DIR, "backup"));
    assert.equal(read(`${SYNC_DIR}/backup/${time}/mac/a.tex`), "Zeile CLARA\n");
  });

  test("words that an app could not put away in time are told of later", async () => {
    const drop = host.keepUnsaved("sec/a.tex", "one\n");
    host.keepUnsaved("a.tex", "two\n");
    drop();
    host.announceCopies();
    host.announceCopies();
    assert.deepEqual(copies, [["a.tex", "two\n"]]);
  });

  test("the folder of copies is a link: nothing is touched there", async () => {
    const outside = fs.mkdtempSync(Path.join(os.tmpdir(), "outside-"));
    fs.writeFileSync(Path.join(outside, "unsaved-1-x"), "mine");
    fs.mkdirSync(Path.join(dir, SYNC_DIR, "backup"), { recursive: true });
    fs.symlinkSync(
      outside,
      Path.join(dir, SYNC_DIR, "backup", "online-editor"),
    );
    host.announceCopies();
    assert.throws(() => host.keepUnsaved("a.tex", "x"));
    assert.deepEqual(fs.readdirSync(outside), ["unsaved-1-x"]);
    assert.deepEqual(copies, []);
    fs.rmSync(outside, { recursive: true });
  });

  test("a sync in the queue does not slip in between", async () => {
    // one runs, one by hand waits, then the switch hands over
    const running = folders.syncSilently(dir);
    const byHand = folders.syncSilently(dir);
    blocked = true;
    const given = host.handOver("a.tex", "Zeile KKK\n", "Zeile\n");
    await Promise.allSettled([running, byHand, given]);
    await assert.rejects(byHand, { kind: "busy" });
    assert.equal(read("a.tex"), "Zeile KKK\n");
    assert.equal(server.text("a.tex"), "Zeile\n"); // the page sends it
  });

  test("renamed by somebody at that moment: asks instead of a second file", async () => {
    server.remove("a.tex");
    server.set("b.tex", "Zeile\n");
    await host.handOver("a.tex", "Zeile getippt\n", null);
    const { attention } = await folders.syncSilently(dir);
    assert.ok(attention);
    assert.equal(server.text("a.tex"), undefined);
    assert.equal(read("a.tex"), "Zeile getippt\n");
  });

  test("an automatic sync that began before the switch does not run into it", async () => {
    const before = server.calls.length;
    blocked = true;
    fs.writeFileSync(Path.join(dir, "a.tex"), "Zeile KKK\n");
    await assert.rejects(folders.syncSilently(dir, {}), {
      kind: "busy",
    });
    assert.equal(server.calls.length, before);
    assert.equal(server.text("a.tex"), "Zeile\n");
    await folders.syncSilently(dir, { bySwitch: true });
    assert.equal(server.text("a.tex"), "Zeile KKK\n");
  });
});
