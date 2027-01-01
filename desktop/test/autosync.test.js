"use strict";
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const {
  AutoSync,
  TICK_MS,
  MAX_WAIT_MS,
  POLL_MS,
  POLL_IN_BACKGROUND_MS,
} = require("../main/sync/AutoSync");

let world, auto;

beforeEach(() => {
  world = {
    now: 0,
    local: "a",
    version: "1",
    syncs: 0,
    polls: 0,
    states: [],
    focused: true,
    busy: false,
    attention: false,
  };
  auto = new AutoSync({
    signature: () => world.local,
    readVersion: async () => {
      world.polls++;
      if (world.fail) throw Object.assign(new Error("x"), { kind: world.fail });
      return world.version;
    },
    sync: async () => {
      if (world.fail) throw Object.assign(new Error("x"), { kind: world.fail });
      world.syncs++;
      const signature = world.local;
      const version = world.version;
      await world.during?.();
      return {
        attention: world.attention,
        retry: world.retry,
        signature,
        version,
      };
    },
    isBusy: () => world.busy,
    isFocused: () => world.focused,
    onState: (state) => world.states.push(state),
    now: () => world.now,
  });
});

async function pass(ms) {
  for (const end = world.now + ms; world.now < end;) {
    world.now += TICK_MS;
    await auto.tick();
  }
}

describe("auto sync", () => {
  test("syncs on opening, then only when something changed", async () => {
    await auto.tick();
    assert.equal(world.syncs, 1);
    await pass(60_000);
    assert.equal(world.syncs, 1);
    assert.ok(world.polls <= 7);
    assert.equal(auto.state, "synced");
  });

  test("waits for a pause in typing, but not for ever", async () => {
    await auto.tick();
    await pass(12_000);
    for (let i = 0; i < 3; i++) {
      world.local += "x";
      await pass(TICK_MS);
    }
    assert.equal(world.syncs, 1);
    await pass(TICK_MS);
    assert.equal(world.syncs, 2);
    for (let i = 0; i <= MAX_WAIT_MS / TICK_MS + 2; i++) {
      world.local += "x";
      await pass(TICK_MS);
    }
    assert.equal(world.syncs, 3);
  });

  test("a new version on the server is picked up at the next poll", async () => {
    await auto.tick();
    world.version = "2";
    await pass(POLL_MS + TICK_MS);
    assert.equal(world.syncs, 2);
  });

  test("polls less often in the background", async () => {
    await auto.tick();
    world.focused = false;
    world.polls = 0;
    await pass(5 * POLL_IN_BACKGROUND_MS);
    assert.ok(world.polls >= 4 && world.polls <= 5, String(world.polls));
  });

  test("typing during a sync is not taken for synced", async () => {
    world.during = () => {
      world.local = "getippt";
      world.during = null;
    };
    await auto.tick();
    await pass(POLL_MS + TICK_MS);
    assert.equal(world.syncs, 2);
  });

  test("offline: keeps trying and catches up when the server is back", async () => {
    await auto.tick();
    world.fail = "offline";
    world.local = "offline geschrieben";
    await pass(60_000);
    assert.equal(auto.state, "offline");
    assert.equal(world.syncs, 1);
    world.fail = null;
    await pass(POLL_MS + TICK_MS);
    assert.equal(world.syncs, 2);
    assert.equal(auto.state, "synced");
  });

  test("a failed sync is repeated although nothing changed since", async () => {
    world.during = () => {
      throw Object.assign(new Error("x"), { kind: "offline" });
    };
    await auto.tick();
    assert.equal(auto.state, "offline");
    world.during = null;
    await pass(POLL_MS + TICK_MS);
    assert.equal(auto.state, "synced");
  });

  test("an open question is shown and does not cause a sync on every tick", async () => {
    world.attention = true;
    await auto.tick();
    await pass(60_000);
    assert.equal(auto.state, "attention");
    assert.equal(world.syncs, 1);
  });

  test("a file that failed is tried again, less and less often", async () => {
    world.retry = true;
    await auto.tick();
    assert.equal(auto.state, "error");
    await pass(60 * 60_000);
    assert.ok(world.syncs >= 12 && world.syncs <= 20, String(world.syncs));
    world.retry = false;
    await pass(6 * 60_000);
    assert.equal(auto.state, "synced");
  });

  test("never shows synced while something waits to be sent", async () => {
    await auto.tick();
    assert.equal(auto.state, "synced");
    world.local = "b";
    await pass(TICK_MS);
    assert.equal(auto.state, "syncing");
  });

  test("a change that is undone before the sync does not stay syncing", async () => {
    await auto.tick();
    world.local = "b";
    await pass(TICK_MS);
    world.local = "a";
    await pass(TICK_MS);
    assert.equal(auto.state, "synced");
  });

  test("steady writing stays far below the server's limit", async () => {
    await auto.tick();
    world.syncs = world.polls = 0;
    for (let i = 0; i < 100; i++) {
      if (i % 2) world.local += "x";
      await pass(TICK_MS);
    }
    // 5 minutes; a sync takes up to 4 calls
    assert.ok(
      (world.syncs * 4 + world.polls) / 5 <= 25,
      `${world.syncs} ${world.polls}`,
    );
  });

  test("paused: nothing happens; going on syncs at once", async () => {
    await auto.tick();
    auto.setPaused(true);
    world.local = "b";
    world.version = "2";
    world.polls = 0;
    await pass(120_000);
    assert.deepEqual([world.syncs, world.polls, auto.state], [1, 0, "paused"]);
    auto.setPaused(false);
    await new Promise(setImmediate);
    assert.equal(world.syncs, 2);
  });

  test("pausing during a sync stays paused", async () => {
    world.during = () => auto.setPaused(true);
    await auto.tick();
    assert.equal(world.states.at(-1), "paused");
  });

  test("keeps out of the way of a sync started by hand, and stops", async () => {
    world.busy = true;
    await pass(30_000);
    assert.equal(world.syncs, 0);
    world.busy = false;
    auto.stop();
    await pass(30_000);
    assert.equal(world.syncs, 0);
  });
});
