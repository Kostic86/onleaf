"use strict";
// The switch between the server's editor and the local one. Random work with a
// bad connection is in stressSwitch.js; here are fixed runs of it and the
// order of things.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const {
  ModeSwitch,
  IDLE_MS,
  LOST_AFTER_MS,
} = require("../main/live/ModeSwitch");
const { run } = require("./stressSwitch");

function makeWorld(overrides = {}) {
  const world = {
    now: 0,
    up: true,
    idle: Infinity,
    server: "a",
    log: [],
    syncs: ["synced"],
    tree: { 1: "m.tex" },
    page: { text: "a", docId: "1", samePage: true, cursor: 3 },
    ...overrides,
  };
  const log = (...words) => world.log.push(words.join(" "));
  const live = () => ({
    load: async () => log("load"),
    show: () => log("show"),
    hide: () => log("hide"),
    destroy: () => log("destroy"),
    readState: async () => world.page && { ...world.page },
    readTree: async () => world.tree && new Map(Object.entries(world.tree)),
  });
  const mode = new ModeSwitch({
    createLive: live,
    now: () => world.now,
    wait: async (ms) => {
      world.now += ms;
      world.onWait?.();
    },
    within: (_ms, promise) => promise.catch(() => null),
    onMode: (name) => log(`[${name}]`),
    host: {
      mayGoLive: () => !world.forbidden,
      hasDocument: (path) => Object.values(world.tree ?? {}).includes(path),
      commonText: async () => "a",
      dirty: () => Boolean(world.dirty),
      reachable: async () => world.up,
      idleMs: () => world.idle,
      readServer: async () => {
        if (!world.up) throw new Error("offline");
        return world.server;
      },
      handOver: async (path, text) => {
        log("handOver", path, text);
        if (world.handOverFails) throw new Error("unsafe");
      },
      confirm: async (path, text) => log("confirm", path, text),
      keepUnsaved: () => () => {},
      keepCopy: async (name, text) => log("keepCopy", name, text),
      sync: async () => {
        log("sync");
        return world.syncs.length > 1 ? world.syncs.shift() : world.syncs[0];
      },
      openLocal: (path, cursor) => log("openLocal", path, cursor),
    },
  });
  const pass = async (ms) => {
    for (const end = world.now + ms; world.now < end;) {
      world.now += 2000;
      await mode.tick();
    }
  };
  const take = () => world.log.splice(0);
  return { world, mode, pass, take };
}

const LIVE = ["sync", "load", "[switching]", "show", "[live]"];

describe("mode switch", () => {
  test("goes live: the local editor is locked only when it will work", async () => {
    const { mode, take } = makeWorld();
    await mode.tick();
    assert.deepEqual(take(), LIVE);
  });

  test("does not take the local editor away while something is typed", async () => {
    const { world, mode, pass, take } = makeWorld({ idle: 0 });
    await pass(20000);
    assert.deepEqual(take(), []);
    world.idle = IDLE_MS;
    await pass(8000);
    assert.equal(mode.mode, "live");
  });

  test("a folder that must not sync does not go live", async () => {
    const { world, pass, take } = makeWorld({ forbidden: true });
    await pass(20000);
    assert.deepEqual(take(), []);
    world.forbidden = false;
    await pass(8000);
    assert.deepEqual(take(), LIVE);
  });

  test("connection lost: the page's text goes to the folder, the page stays", async () => {
    const { world, mode, pass, take } = makeWorld();
    await mode.tick();
    take();
    world.up = false;
    world.page.text = "a and typed";
    await pass(LOST_AFTER_MS);
    assert.deepEqual(take(), [
      "[switching]",
      "hide",
      "handOver m.tex a and typed",
      "[local]",
      "openLocal m.tex 3",
    ]);
    assert.equal(mode.blocksSync, true);
    // back: nothing is synced before the server has the page's text
    world.up = true;
    let waits = 0;
    world.onWait = () => {
      if (++waits === 4) world.server = "a and typed";
    };
    await pass(6000);
    assert.deepEqual(take(), [
      "confirm m.tex a and typed",
      "sync",
      "[switching]",
      "show",
      "[live]",
    ]);
    assert.equal(mode.blocksSync, false);
  });

  test("one failed answer after a sleep is no lost connection", async () => {
    const { world, mode, pass, take } = makeWorld();
    await mode.tick();
    take();
    world.now += 3600 * 1000;
    world.up = false;
    await mode.tick();
    world.up = true;
    await pass(6000);
    assert.deepEqual(take(), []);
  });

  test("a page that was reloaded is destroyed before the folder is synced", async () => {
    const { world, mode, pass, take } = makeWorld();
    await mode.tick();
    world.up = false;
    world.page.text = "a and typed";
    await pass(LOST_AFTER_MS);
    take();
    world.up = true;
    world.page = { ...world.page, text: "a", samePage: false };
    await pass(6000);
    const log = take();
    assert.ok(!log.some((line) => line.startsWith("confirm")));
    assert.ok(log.includes("destroy"));
    assert.ok(log.indexOf("destroy") < log.indexOf("sync"), log.join(", "));
  });

  test("another document in the page confirms nothing", async () => {
    const { world, mode, pass, take } = makeWorld();
    await mode.tick();
    world.up = false;
    await pass(LOST_AFTER_MS);
    take();
    world.up = true;
    world.page.docId = "2"; // same text, other file
    await pass(6000);
    const log = take();
    assert.ok(!log.some((line) => line.startsWith("confirm")));
    assert.ok(log.includes("destroy"));
  });

  test("the document's id decides, also after it was renamed", async () => {
    const { world, mode, pass, take } = makeWorld();
    await mode.tick();
    world.tree = { 1: "new/m.tex", 2: "m2.tex" };
    await pass(2000);
    world.up = false;
    take();
    await pass(LOST_AFTER_MS);
    assert.ok(take().includes("handOver new/m.tex a"));
  });

  test("a name that went to another file is not trusted when saving", async () => {
    const { world, mode, take } = makeWorld();
    await mode.tick();
    // m.tex exists, but is now another document
    world.tree = { 1: "old.tex", 2: "m.tex" };
    take();
    await mode.stop();
    assert.ok(take().includes("handOver old.tex a"));
  });

  test("what was agreed on for one path says nothing about another", async () => {
    const { world, mode } = makeWorld();
    const given = [];
    mode.host.handOver = async (...args) => given.push(args);
    mode.host.commonText = async (path, _text, agreed) =>
      path === "m.tex" ? "a" : agreed;
    await mode.tick();
    // The folder still has the old document under the new name.
    world.tree = { 1: "b.tex", 2: "m.tex" };
    await mode.stop();
    assert.deepEqual(given, [["b.tex", "a", null]]);
  });

  test("an open question keeps the local editor, unlocked", async () => {
    const { world, mode, pass, take } = makeWorld({ syncs: ["attention"] });
    await mode.tick();
    assert.deepEqual(take(), ["sync"]);
    world.syncs = ["synced"];
    await mode.retry(); // as after the answer
    assert.equal(mode.mode, "live");
    await pass(2000);
  });

  test("the user can stay offline and come back", async () => {
    const { mode, pass, take } = makeWorld();
    await mode.tick();
    take();
    await mode.setOffline(true);
    assert.deepEqual(take(), [
      "[switching]",
      "hide",
      "handOver m.tex a",
      "confirm m.tex a",
      "sync",
      "[local]",
      "openLocal m.tex 3",
    ]);
    await pass(60000);
    assert.equal(mode.mode, "local");
    await mode.setOffline(false);
    assert.equal(mode.mode, "live");
  });

  for (const [what, broken] of [
    ["of a file that cannot be assigned", { tree: null }],
    ["that cannot be written", { handOverFails: true }],
  ]) {
    test(`text ${what} is kept as a copy`, async () => {
      const { world, mode, pass, take } = makeWorld();
      await mode.tick();
      world.page.text = "a typed";
      Object.assign(world, broken, { up: false });
      if (!world.tree) mode.paths.clear();
      await pass(LOST_AFTER_MS);
      assert.ok(take().some((line) => /^keepCopy .* a typed$/.test(line)));
      assert.equal(mode.mode, "local");
    });
  }

  test("a crashed page: its last text goes to the folder, then it is gone", async () => {
    const { world, mode, take } = makeWorld();
    await mode.tick();
    world.page.text = "a typed";
    await mode.tick();
    take();
    world.page = null;
    await mode.pageGone();
    const log = take();
    assert.ok(log.includes("handOver m.tex a typed"));
    assert.ok(log.includes("destroy"));
    assert.equal(mode.blocksSync, false);
  });

  test("closing saves first and then waits a short time for the server", async () => {
    const quick = makeWorld();
    await quick.mode.tick();
    quick.take();
    await quick.mode.stop();
    assert.deepEqual(quick.take(), [
      "hide",
      "handOver m.tex a",
      "confirm m.tex a",
      "destroy",
    ]);
    const slow = makeWorld();
    await slow.mode.tick();
    slow.take();
    slow.world.page.text = "a unsent";
    const began = slow.world.now;
    await slow.mode.stop();
    assert.deepEqual(slow.take(), [
      "hide",
      "handOver m.tex a unsent",
      "destroy",
    ]);
    assert.ok(slow.world.now - began <= 5000);
  });

  test("the words are on disk before anything else is asked", async () => {
    const { world, mode } = makeWorld();
    await mode.tick();
    world.page.text = "a typed";
    await mode.tick();
    const order = [];
    mode.host.keepUnsaved = (path, text) => {
      order.push(`unsaved ${path} ${text}`);
      return () => order.push("dropped");
    };
    const { readTree } = mode.live;
    mode.live.readTree = () => (order.push("tree"), readTree());
    const { handOver } = mode.host;
    mode.host.handOver = (...a) => (order.push("handOver"), handOver(...a));
    await mode.stop();
    assert.deepEqual(order, [
      "unsaved m.tex a typed",
      "tree",
      "handOver",
      "dropped",
    ]);
  });

  test("the page stops answering while it is being saved: the newest text counts", async () => {
    const { world, mode, take } = makeWorld();
    await mode.tick();
    take();
    world.page.text = "a and the last words"; // after the last look at it
    mode.host.keepUnsaved = () => {
      world.page = null;
      return () => {};
    };
    await mode.stop();
    assert.ok(take().includes("handOver m.tex a and the last words"));
  });

  test("a server that never answers does not hold up closing", async () => {
    const { mode, take } = makeWorld();
    await mode.tick();
    take();
    mode.host.readServer = () => new Promise(() => {});
    mode.within = async () => null; // its time limit
    await mode.stop();
    assert.deepEqual(take(), ["hide", "handOver m.tex a", "destroy"]);
  });

  test("a failing switch ends in the local editor", async () => {
    const { mode, take } = makeWorld();
    mode.host.sync = async () => {
      throw new Error("x");
    };
    await mode.tick();
    assert.equal(mode.mode, "local");
    assert.equal(mode.error.message, "x");
    assert.deepEqual(take(), []);
  });
});

describe("random work with a bad connection", () => {
  for (let seed = 1; seed <= 12; seed++) {
    test(`seed ${seed}`, async () => {
      const { lost, twice, wrongFile, equal } = await run(seed);
      assert.deepEqual([lost, twice, wrongFile, equal], [[], [], [], true]);
    });
  }
});
