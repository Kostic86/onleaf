"use strict";
// Random work in live and local mode with several files, two of them with the
// same name, and a connection that comes and goes: no word may vanish, appear
// twice or end up in another file. Runs the real SyncController, AutoSync,
// FolderHost and ModeSwitch. Not part of `npm test`:
//   node test/stressSwitch.js [first seed] [milliseconds] [last seed]   V=1 prints each step
// ALWAYS_TRUST=1 is the counter-check: trusting the page's text without the
// server's word for it has to make this fail.
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const Module = require("node:module");

// SyncController needs Electron only for dialogs, focus and the keychain.
const load = Module._load;
Module._load = (name, ...rest) =>
  name === "electron"
    ? {
        BrowserWindow: { getFocusedWindow: () => null },
        dialog: {},
        safeStorage: {},
      }
    : load(name, ...rest);
const { SyncController } = require("../main/sync/SyncController");
Module._load = load;

const { FakeOverleaf, PROJECT_ID, KEY } = require("./fakeOverleaf");
const { FakeLive } = require("./fakeLive");
const { ModeSwitch } = require("../main/live/ModeSwitch");
const { FolderHost } = require("../main/live/FolderHost");
const { OverleafClient } = require("../main/sync/OverleafClient");
const { ProjectSync } = require("../main/sync/ProjectSync");

const read = (path) =>
  fs.existsSync(path) ? fs.readFileSync(path, "utf8") : null;

async function run(seed) {
  let x = seed * 7919;
  const random = (n) => (x = (x * 48271) % 2147483647) % n;
  // Every document has words of its own, or nobody could tell two apart that
  // swapped their names.
  const textOf = (docId) =>
    Array.from({ length: 14 }, (_, i) =>
      i % 2 ? "" : `Absatz ${docId} ${i}`,
    ).join("\n") + "\n";
  const server = await new FakeOverleaf({
    "a/main.tex": textOf("id-a"),
    "b/main.tex": textOf("id-b"),
    "m.tex": textOf("id-m"),
  }).start();
  const ids = new Map([
    ["id-a", "a/main.tex"],
    ["id-b", "b/main.tex"],
    ["id-m", "m.tex"],
  ]);
  const dir = fs.realpathSync(
    fs.mkdtempSync(Path.join(os.tmpdir(), "switch-")),
  );
  ProjectSync.link(dir, { id: PROJECT_ID, name: "x", server: server.url });
  const net = {
    up: true,
    chaos: true,
    loseAnswer: () => net.chaos && random(6) === 0,
  };
  let clock = 0;
  let lives = [];
  let asked = 0;
  const copies = [];
  /** word -> id of the document it was written in */
  const words = new Map();
  const addTo = (content, from, prefix, docId) => {
    const all = content.split("\n");
    const word = `${prefix}${words.size}`;
    words.set(word, docId);
    all[from + random(3) * 2] += ` ${word}`;
    return all.join("\n");
  };
  const anyId = () => [...ids.keys()][random(ids.size)];
  const other = () => {
    const docId = anyId();
    const path = ids.get(docId);
    if (server.text(path) !== undefined)
      server.set(path, addTo(server.text(path), 8, "C", docId));
  };
  const tool = server.tool.bind(server);
  server.tool = (name, args) => {
    if (!net.up) throw new Error("DROP");
    if (net.chaos && random(40) === 0) net.up = false;
    if (net.chaos && random(25) === 0) other();
    return tool(name, args);
  };
  const client = new OverleafClient({
    serverUrl: server.url,
    key: KEY,
    wait: async () => {},
  });

  // ---- the app, without windows
  let mode = null;
  const desktop = {
    sessions: new Map(),
    projectWindows: new Map(),
    sendCommand: () => {},
    appState: { store: { get: () => undefined, set: () => {} } },
    live: {
      server: { origin: server.url },
      firstServer: null,
      t: (key) => key,
      blocksSync: () => Boolean(mode?.blocksSync),
      retry: () => {},
    },
  };
  const folders = new SyncController(desktop);
  folders.client = () => client;
  Object.defineProperty(folders, "hasKey", { value: true });
  const silently = folders._runSilently.bind(folders);
  folders._runSilently = async (path, options) => {
    const result = await silently(path, options);
    if (result.open.length > 0) asked++;
    return result;
  };
  let auto = null;
  const openProject = () => {
    folders.startAuto(dir);
    auto = folders.autos.get(dir);
    clearInterval(auto.timer);
    auto.now = () => clock;
    auto.reset();
    mode = new ModeSwitch({
      createLive: () => (
        lives.push(new FakeLive(server, ids, net, anyId())),
        lives.at(-1)
      ),
      now: () => clock,
      within: (_ms, promise) => promise.catch(() => null),
      wait: async (ms) => {
        clock += ms;
        for (const live of lives) live.step();
        // What goes on by itself while the switch waits:
        await auto.tick();
        if (net.chaos && random(12) === 0) net.up = !net.up;
      },
      host: new FolderHost({
        rootPath: dir,
        projectId: PROJECT_ID,
        folders,
        reachable: async () => net.up,
        mayGoLive: () => true,
        idleMs: () => 1e6,
        openLocal: () => {},
        onCopy: (_name, file) => copies.push(read(file)),
      }),
    });
    if (process.env.ALWAYS_TRUST) mode._arrived = async () => true;
  };
  const closeProject = async () => {
    await mode.stop();
    folders.stopAuto(dir);
    await folders.settled(dir);
    for (const live of lives)
      if (live.alive) throw new Error("a page survived closing");
    lives = [];
  };
  openProject();
  await folders._runSilently(dir).catch(() => {});

  const step = async () => {
    clock += 2000;
    // A page may lag behind what the folder already has.
    for (const live of lives) if (!net.chaos || random(3)) live.step();
    // At the same time, as in the app.
    await Promise.all([mode.tick(), auto.tick()]);
  };
  const shownLive = () =>
    mode.mode === "live" && mode.live?.visible ? mode.live : null;
  const write = () => {
    const live = shownLive();
    if (live && live.text !== undefined)
      live.type(addTo(live.text, 0, "K", live.shown));
    else if (mode.mode === "local") {
      const docId = anyId();
      const file = Path.join(dir, ids.get(docId));
      if (fs.existsSync(file))
        fs.writeFileSync(file, addTo(read(file), 0, "K", docId));
    }
  };
  let renamed = 0;
  for (let i = 0; i < 45; i++) {
    const what = random(17);
    const live = shownLive();
    if (what < 5) write();
    if (what === 5) other();
    if (what === 6) net.up = !net.up;
    if (what === 7) await mode.setOffline(!mode.wantsOffline);
    // Unsent text in a visible page is lost by a reload, as in Overleaf itself.
    // Once it was handed over, nothing may be lost any more.
    const handed = mode.live && mode.handedOver;
    if (handed ? random(6) === 0 : what === 8 && live && !live.unsent)
      mode.live.reload();
    if (what === 9 && random(2) === 0) {
      await closeProject();
      openProject();
    }
    if ((what === 10 || what === 11) && live) live.open(anyId());
    if (what === 12 && live && !live.unsent && net.up && ids.size < 6) {
      // a new file with a name that exists already, opened at once
      const docId = `id-${ids.size}`;
      const path = `n${ids.size}/main.tex`;
      server.set(path, textOf(docId));
      ids.set(docId, path);
      live.open(docId);
      write();
    }
    if (what === 13 && net.up && renamed < 2 && live && !live.unsent) {
      const docId = anyId();
      const from = ids.get(docId);
      const to = `r${++renamed}/${Path.basename(from)}`;
      const content = server.text(from);
      server.remove(from);
      server.set(to, content);
      ids.set(docId, to);
    }
    if (what === 14 && net.up && live && !live.unsent && random(2) === 0) {
      // one file gets the name that another one had
      const [one, two] = [anyId(), anyId()];
      const [p1, p2] = [ids.get(one), ids.get(two)];
      const [t1, t2] = [server.text(p1), server.text(p2)];
      if (one !== two && t1 !== undefined && t2 !== undefined) {
        const moved = `s${i}/${Path.basename(p1)}`;
        server.remove(p1);
        server.set(moved, t1);
        server.remove(p2);
        server.set(p1, t2);
        ids.set(one, moved);
        ids.set(two, p1);
      }
    }
    await step();
    if (process.env.V) {
      const short = (t) =>
        (t ?? "-")
          .split("\n")
          .filter(Boolean)
          .map((l) => l.replace(/Absatz \S+ \d+ ?/, ""))
          .join("|");
      console.log(
        i,
        what,
        mode.mode,
        net.up ? "on" : "OFF",
        mode.handedOver ? `handed ${mode.handedOver.path}` : "",
        mode.error?.message ?? "",
      );
      for (const [docId, path] of ids)
        console.log(
          "  ",
          docId,
          path,
          "\n     server",
          short(server.text(path)),
          "\n     mac   ",
          short(read(Path.join(dir, path))),
          mode.live?.shown === docId
            ? `\n     page   ${short(mode.live.text)} ${mode.live.samePage ? "" : "RELOADED"} ${mode.live.unsent ? "unsent" : ""}`
            : "",
        );
    }
  }
  net.chaos = false;
  net.up = true;
  mode.wantsOffline = false;
  for (let i = 0; i < 50; i++) await step();
  const endedLive = mode.mode === "live";
  await closeProject();
  if (asked === 0) await folders._runSilently(dir);

  const count = (content, word) =>
    ((content ?? "").match(new RegExp(`${word}\\b`, "g")) || []).length;
  const everywhere =
    [...server.files.values()].join("\n") +
    copies.join("\n") +
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(
        (e) =>
          e.isFile() &&
          !e.parentPath.includes(".overleaf-sync/base") &&
          !e.parentPath.includes(".overleaf-sync/sent"),
      )
      .map((e) => read(Path.join(e.parentPath, e.name)))
      .join("\n");
  const lost = [];
  const twice = [];
  const wrongFile = [];
  for (const [word, docId] of words) {
    const home = count(server.text(ids.get(docId)), word);
    if (
      home === 0 &&
      (asked === 0
        ? copies.every((c) => !count(c, word))
        : count(everywhere, word) === 0)
    )
      lost.push(word);
    if (home > 1) twice.push(word);
    for (const [id, path] of ids)
      if (id !== docId && count(server.text(path), word) > 0)
        wrongFile.push(word);
  }
  let equal = true;
  if (asked === 0)
    for (const path of ids.values())
      equal &&= read(Path.join(dir, path)) === server.text(path);
  server.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  return {
    lost,
    twice,
    wrongFile,
    equal,
    asked: asked > 0,
    endedLive,
    words: words.size,
    copies: copies.length,
  };
}

module.exports = { run };

async function main() {
  const [first = 1, time = 20000, last = 1e9] = process.argv
    .slice(2)
    .map(Number);
  const began = Date.now();
  const total = {
    runs: 0,
    words: 0,
    asked: 0,
    endedLive: 0,
    copies: 0,
    wrong: 0,
  };
  for (let seed = first; Date.now() - began < time && seed < last; seed++) {
    const result = await run(seed).catch((error) => ({
      lost: [error.stack],
      twice: [],
      wrongFile: [],
      words: 0,
    }));
    total.runs++;
    total.words += result.words;
    for (const name of ["asked", "endedLive"])
      total[name] += Boolean(result[name]);
    total.copies += result.copies || 0;
    const bad =
      result.lost.length + result.twice.length + result.wrongFile.length;
    if (bad > 0 || !result.equal) {
      if (++total.wrong <= 3)
        console.log("seed", seed, JSON.stringify(result).slice(0, 500));
    }
  }
  console.log(total);
  process.exitCode = total.wrong > 0 ? 1 : 0;
}

if (require.main === module) main();
