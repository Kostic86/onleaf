"use strict";
// macOS may refuse the keychain, above all after an update of an app without
// Apple's signature. Syncing has to work all the same.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const safeStorage = {
  allowed: true,
  isEncryptionAvailable: () => safeStorage.allowed,
  encryptString: (text) => Buffer.from(`locked ${text}`),
  decryptString: (data) => {
    if (!safeStorage.allowed) throw new Error("refused");
    return data.toString().slice("locked ".length);
  },
};
const load = Module._load;
Module._load = (name, ...rest) =>
  name === "electron"
    ? { BrowserWindow: {}, dialog: {}, safeStorage }
    : load(name, ...rest);
const { SyncController } = require("../main/sync/SyncController");
Module._load = load;
const { FakeOverleaf, KEY } = require("./fakeOverleaf");

const controller = (origin, stored) =>
  new SyncController({
    sessions: new Map(),
    projectWindows: new Map(),
    appState: {
      store: {
        get: (name) => stored[name],
        set: (name, value) => void (stored[name] = value),
      },
    },
    live: { server: { origin }, t: (key) => key },
  });

test("the key works without the keychain and is not written down", async (t) => {
  const server = await new FakeOverleaf({ "a.tex": "x" }).start();
  t.after(() => server.stop());
  t.after(() => (safeStorage.allowed = true));
  const stored = {};

  safeStorage.allowed = false;
  const refused = controller(server.url, stored);
  assert.equal(await refused.setKey(server.url, KEY), false);
  assert.equal(refused.hasKey, true);
  assert.equal(refused.client().key, KEY);
  assert.doesNotMatch(JSON.stringify(stored), /olmcp_/);
  assert.equal(stored.overleafKeys, undefined);
  assert.equal(controller(server.url, stored).hasKey, false); // after a restart

  safeStorage.allowed = true;
  assert.equal(
    await controller(server.url, stored).setKey(server.url, KEY),
    true,
  );
  assert.equal(controller(server.url, stored).client().key, KEY);

  // Stored, but refused this time: not usable, and not thrown away.
  safeStorage.allowed = false;
  const later = controller(server.url, stored);
  assert.equal(later.hasKey, false);
  assert.throws(() => later.client(), { kind: "auth" });
  safeStorage.allowed = true;
  assert.equal(controller(server.url, stored).hasKey, true);

  const last = controller(server.url, stored);
  assert.equal(last.forgetKey(), KEY);
  assert.equal(last.hasKey, false);
});
