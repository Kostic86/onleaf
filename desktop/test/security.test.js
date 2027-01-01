"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const zlib = require("node:zlib");
const { inspect } = require("node:util");
const { ProjectSync } = require("../main/sync/ProjectSync");
const { ModeSwitch } = require("../main/live/ModeSwitch");
const { Compiler } = require("../main/project/Compiler");
const TexEnvironment = require("../main/project/TexEnvironment");
const {
  OverleafClient,
  OverleafClientError,
} = require("../main/sync/OverleafClient");
const { normalizeAddress, probeServer } = require("../main/live/serverAddress");
const { ServerAccount } = require("../main/live/ServerAccount");

const ORIGIN = "https://tex.example.org";
const KEY = "olmcp_" + "a1".repeat(32);
const SECRET = "PRIVATE_PAGE_COOKIE_TOKEN";
const PROJECT = "0123456789abcdef01234567";
const BAD_PATHS = [
  "../../.zshenv",
  "/etc/x",
  "a/../../x",
  "build/x.tex",
  ".overleaf-sync/state.json",
  "a\\..\\x",
  "x\0y",
];

function tempFolder(t) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(Path.join(__dirname, ".security-")),
  );
  // Keep production merge scratch files inside this disposable test folder too.
  t.mock.method(os, "tmpdir", () => dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshot(root) {
  const entries = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const path = Path.join(dir, name);
      const relative = Path.relative(root, path);
      const stat = fs.lstatSync(path);
      if (stat.isSymbolicLink())
        entries.push([relative, "link", fs.readlinkSync(path)]);
      else if (stat.isDirectory()) {
        entries.push([relative, "directory"]);
        walk(path);
      } else
        entries.push([
          relative,
          "file",
          fs.readFileSync(path).toString("base64"),
        ]);
    }
  };
  walk(root);
  return entries;
}

function projectFolder(t) {
  const dir = tempFolder(t);
  const root = Path.join(dir, "projects", "paper");
  fs.mkdirSync(Path.join(root, "a"), { recursive: true });
  fs.mkdirSync(Path.join(dir, "outside"));
  fs.writeFileSync(Path.join(dir, ".zshenv"), "keep shell settings\n");
  fs.writeFileSync(Path.join(dir, "outside", "x.tex"), "keep outside\n");
  fs.symlinkSync(Path.join(dir, "outside"), Path.join(root, "linked"));
  return { dir, root };
}

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function safeError(code) {
  return (error) => {
    assert.ok(error instanceof Error);
    assert.equal(inspect(error).includes(KEY), false);
    assert.equal(inspect(error).includes(SECRET), false);
    if (code) assert.equal(error.code, code);
    return true;
  };
}

function reply(body, url = ORIGIN + "/login", status = 200) {
  return {
    url,
    status,
    ok: status >= 200 && status < 300,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    json: async () => (typeof body === "string" ? JSON.parse(body) : body),
    arrayBuffer: async () => body,
  };
}

function account(fetchFn) {
  return new ServerAccount({
    origin: ORIGIN,
    session: { fetch: fetchFn, clearStorageData: async () => {} },
    openWindow: () => assert.fail("no sign-in window expected"),
  });
}

describe("server-named paths", () => {
  for (const path of [...BAD_PATHS, "linked/x.tex", "linked/new/deep.tex"]) {
    for (const method of ["handOver", "confirm"]) {
      test(`${method} rejects ${JSON.stringify(path)} without any filesystem change`, async (t) => {
        const { dir, root } = projectFolder(t);
        const before = snapshot(dir);
        try {
          if (method === "handOver") {
            await assert.rejects(
              ProjectSync.handOver(root, path, "attacker\n", null),
              Error,
            );
          } else {
            assert.throws(
              () => ProjectSync.confirm(root, path, "attacker\n"),
              Error,
            );
          }
        } finally {
          assert.deepEqual(snapshot(dir), before);
        }
      });
    }

    test(`a complete live/offline/online ModeSwitch run rejects ${JSON.stringify(path)}`, async (t) => {
      const { dir, root } = projectFolder(t);
      const before = snapshot(dir);
      let now = 0;
      let text = "server text\n";
      let online = true;
      let handOvers = 0;
      let confirmations = 0;
      const mode = new ModeSwitch({
        now: () => now,
        wait: async (ms) => {
          now += ms;
        },
        createLive: () => ({
          load: async () => {},
          show() {},
          hide() {},
          destroy() {},
          readState: async () => ({
            docId: "doc",
            text,
            cursor: 0,
            samePage: true,
          }),
          readTree: async () => new Map([["doc", path]]),
        }),
        host: {
          reachable: async () => online,
          idleMs: () => Infinity,
          mayGoLive: () => true,
          hasDocument: () => true,
          dirty: () => false,
          commonText: async () => "server text\n",
          readServer: async () => text,
          handOver: async (...args) => {
            handOvers++;
            await ProjectSync.handOver(root, ...args);
          },
          confirm: (...args) => {
            confirmations++;
            ProjectSync.confirm(root, ...args);
          },
          keepUnsaved: () => () => {},
          keepCopy: async () => {},
          sync: async () => "synced",
          openLocal: () => assert.fail("an unsafe path must not be opened"),
        },
      });
      t.after(() => mode.stop());
      try {
        await mode.start();
        assert.equal(mode.mode, "live");
        text = "attacker\n";
        online = false;
        await mode.setOffline(true);
        assert.equal(handOvers, 1);
        assert.ok(mode.error instanceof Error);
        assert.equal(mode.mode, "local");
        assert.equal(mode.handedOver, null);
        online = true;
        await mode.setOffline(false);
        assert.equal(mode.mode, "live");
        assert.equal(confirmations, 0);
      } finally {
        // Stop also tries to preserve text: keep its server confirmation available.
        online = true;
        await mode.stop();
        assert.deepEqual(snapshot(dir), before);
      }
    });
  }

  test("a server listing and ZIP containing unsafe names cannot write them", async (t) => {
    const { dir, root } = projectFolder(t);
    ProjectSync.link(root, { id: PROJECT, name: "Paper", server: ORIGIN });
    const before = snapshot(dir);
    const client = {
      history: async () => ({ version: 1, lines: [] }),
      getProject: async () => ({
        access: "readOnly",
        entries: new Map(BAD_PATHS.map((path) => [path, "doc"])),
      }),
      download: async () =>
        new Map(BAD_PATHS.map((path) => [path, Buffer.from("attacker")])),
    };
    const sync = new ProjectSync({ rootPath: root, client });
    const result = await sync.sync();
    assert.deepEqual(
      new Set(result.skipped.map(({ path }) => path)),
      new Set(BAD_PATHS),
    );
    assert.deepEqual(result.pulled, []);
    assert.deepEqual(snapshot(dir), before);
  });

  test("confirm rejects a symlinked sync base without writing outside", async (t) => {
    const { dir, root } = projectFolder(t);
    fs.mkdirSync(Path.join(root, ".overleaf-sync"));
    fs.symlinkSync(
      Path.join(dir, "outside"),
      Path.join(root, ".overleaf-sync", "base"),
    );
    const before = snapshot(dir);
    try {
      assert.throws(
        () => ProjectSync.confirm(root, "x.tex", "attacker\n"),
        Error,
      );
    } finally {
      assert.deepEqual(snapshot(dir), before);
    }
  });

  test("handOver rejects symlinked sync metadata before writing a conflict backup", async (t) => {
    const { dir, root } = projectFolder(t);
    fs.writeFileSync(Path.join(root, "x.tex"), "local change\n");
    fs.symlinkSync(
      Path.join(dir, "outside"),
      Path.join(root, ".overleaf-sync"),
    );
    const before = snapshot(dir);
    try {
      await assert.rejects(
        ProjectSync.handOver(root, "x.tex", "server change\n", "ancestor\n"),
        Error,
      );
    } finally {
      assert.deepEqual(snapshot(dir), before);
    }
  });
});

function compilerWorld(t, rcName) {
  const dir = tempFolder(t);
  const root = Path.join(dir, "paper");
  const bin = Path.join(dir, "bin");
  const home = tempFolder(t); // not in the project, or it would be hidden
  for (const path of [root, bin]) fs.mkdirSync(path);
  const log = Path.join(dir, "args.log");
  const rcLog = Path.join(dir, "rc.log");
  fs.writeFileSync(
    Path.join(bin, "latexmk"),
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$@" > "$TEX_TEST_LOG"',
      'previous=""',
      'for arg in "$@"; do',
      '  if [ "$previous" = "-r" ]; then cat "$arg" >> "$TEX_TEST_RC_LOG"; fi',
      '  previous="$arg"',
      "done",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const changes = {
    HOME: home,
    SHELL: "/bin/sh",
    TEX_TEST_LOG: log,
    TEX_TEST_RC_LOG: rcLog,
  };
  const old = Object.fromEntries(
    Object.keys(changes).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, changes);
  TexEnvironment.resetCache();
  t.after(() => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    TexEnvironment.resetCache();
  });
  fs.writeFileSync(Path.join(root, "main.tex"), "\\documentclass{article}\n");
  const settings = { compiler: "pdflatex", texBinDir: bin, compileTimeout: 2 };
  const rootNode = { type: "doc" };
  const compiler = new Compiler({
    tree: {
      id: PROJECT,
      rootPath: dir, // the stand-in for latexmk and its logs are there too
      absPath: () => Path.join(root, "main.tex"),
      scheduleRescan() {},
    },
    buildsDir: Path.join(dir, "builds"),
    getSettings: () => settings,
  });
  t.after(() => compiler.dispose());
  return {
    root,
    home,
    settings,
    log,
    rcLog,
    rcPath: Path.join(root, rcName || "latexmkrc"),
    compile: (options = {}) => compiler.compile({ rootNode, ...options }),
    args: () => fs.readFileSync(log, "utf8").trim().split("\n"),
  };
}

describe("project compiler trust", () => {
  for (const name of ["latexmkrc", ".latexmkrc"]) {
    test(`${name} requires approval of its current bytes on every compile`, async (t) => {
      const world = compilerWorld(t, name);
      const first = Buffer.from("# approved content\n");
      const changed = Buffer.from("# different command\n");
      fs.writeFileSync(world.rcPath, first);
      await world.compile();
      assert.ok(world.args().includes("-norc"));
      assert.equal(world.args().includes("-r"), false);
      assert.equal(fs.existsSync(world.rcLog), false);
      const asked = [];
      let allowed = false;
      let approved = first;
      world.settings.approveRc = async (path, content) => {
        asked.push([path, Buffer.from(content)]);
        return allowed && content.equals(approved);
      };
      await world.compile();
      assert.equal(world.args().includes("-r"), false);
      allowed = true;
      await world.compile();
      const args = world.args();
      assert.ok(args.includes("-norc"));
      assert.equal(
        Path.basename(args[args.indexOf("-r") + 1]),
        "approved-latexmkrc",
      );
      assert.deepEqual(fs.readFileSync(world.rcLog), first);
      fs.writeFileSync(world.rcPath, changed);
      await world.compile();
      assert.equal(world.args().includes("-r"), false);
      assert.deepEqual(fs.readFileSync(world.rcLog), first);
      assert.deepEqual(asked, [
        [world.rcPath, first],
        [world.rcPath, first],
        [world.rcPath, changed],
      ]);
      approved = changed;
      await world.compile();
      assert.equal(
        Path.basename(world.args()[world.args().indexOf("-r") + 1]),
        "approved-latexmkrc",
      );
      assert.deepEqual(
        fs.readFileSync(world.rcLog),
        Buffer.concat([first, changed]),
      );
      assert.deepEqual(asked.at(-1), [world.rcPath, changed]);
    });
  }

  test("onlyOnRequest automatic compiles start no process or approval prompt", async (t) => {
    const world = compilerWorld(t);
    fs.writeFileSync(world.rcPath, "# untrusted\n");
    world.settings.onlyOnRequest = true;
    world.settings.approveRc = () =>
      assert.fail("automatic compilation must stop before approval");
    // A PDF from before is shown, but must not start a compile after it.
    fs.mkdirSync(Path.join(Path.dirname(world.rcPath), "build"));
    fs.writeFileSync(
      Path.join(Path.dirname(world.rcPath), "build", "main.pdf"),
      "%PDF",
    );
    const shown = await world.compile({ automatic: true, preview: true });
    assert.equal(shown.status, "success");
    assert.ok(shown.outputFiles.every((file) => !file.desktopPreview));
    assert.equal(fs.existsSync(world.log), false);
    const result = await world.compile({ automatic: true });
    assert.equal(result.status, "autocompile-backoff");
    assert.equal(fs.existsSync(world.log), false);
    world.settings.approveRc = async () => false;
    await world.compile({ automatic: false });
    assert.ok(world.args().includes("-norc"));
  });

  test("the user's own temporary HOME config is used without approving project config", async (t) => {
    const world = compilerWorld(t, ".latexmkrc");
    const own = Path.join(world.home, ".latexmkrc");
    fs.writeFileSync(own, "# user config\n");
    fs.writeFileSync(world.rcPath, "# project config\n");
    world.settings.approveRc = async () => false;
    await world.compile();
    const args = world.args();
    assert.ok(args.includes("-norc"));
    assert.deepEqual(
      args.filter((arg, i) => args[i - 1] === "-r"),
      [own],
    );
    assert.equal(fs.readFileSync(world.rcLog, "utf8"), "# user config\n");
  });

  test("changing an rc while its approval is pending cannot run different bytes", async (t) => {
    const world = compilerWorld(t);
    fs.writeFileSync(world.rcPath, "# approved\n");
    world.settings.approveRc = async (_path, content) => {
      assert.equal(content.toString(), "# approved\n");
      fs.writeFileSync(world.rcPath, "# unapproved replacement\n");
      return true;
    };
    await world.compile();
    const read = fs.existsSync(world.rcLog)
      ? fs.readFileSync(world.rcLog, "utf8")
      : "";
    assert.equal(read, "# approved\n");
  });
});

// Small, valid archives let size and corruption attacks run without large allocations.
function zipFile(name = "main.tex", text = "hello\n", deflate = false) {
  const filename = Buffer.from(name);
  const data = Buffer.from(text);
  const packed = deflate ? zlib.deflateRawSync(data) : data;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x800, 6);
  local.writeUInt16LE(deflate ? 8 : 0, 8);
  local.writeUInt32LE(zlib.crc32(data), 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x800, 8);
  central.writeUInt16LE(deflate ? 8 : 0, 10);
  central.writeUInt32LE(zlib.crc32(data), 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(filename.length, 28);
  const end = Buffer.alloc(22);
  const offset = local.length + filename.length + packed.length;
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(offset, 16);
  return {
    buffer: Buffer.concat([local, filename, packed, central, filename, end]),
    central: offset,
  };
}

function downloadClient(t, zip) {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(new URL(url).origin, ORIGIN);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    if (url === ORIGIN + "/mcp") {
      assert.equal(options.headers.Authorization, `Bearer ${KEY}`);
      return reply({
        result: { content: [{ type: "text", text: ORIGIN + "/download.zip" }] },
      });
    }
    assert.equal(url, ORIGIN + "/download.zip");
    assert.equal(options.headers?.Authorization, undefined);
    return reply(zip);
  });
  return new OverleafClient({ serverUrl: ORIGIN, key: KEY });
}

describe("hostile sync service", () => {
  for (const method of ["download", "putFile"]) {
    for (const link of [
      "https://evil.example.org/x",
      "https://tex.example.org.evil.example/x",
      "https://tex.example.org@evil.example/x",
      "https://tex.example.org:444/x",
      "http://tex.example.org/x",
    ]) {
      test(`${method} rejects foreign transfer link ${link} before fetching it`, async (t) => {
        let calls = 0;
        t.mock.method(globalThis, "fetch", async (url) => {
          calls++;
          assert.equal(url, ORIGIN + "/mcp");
          return reply({ result: { content: [{ type: "text", text: link }] } });
        });
        const client = new OverleafClient({ serverUrl: ORIGIN, key: KEY });
        await assert.rejects(
          client[method](PROJECT, "x.tex", Buffer.from("private")),
          (error) => {
            assert.ok(error instanceof OverleafClientError);
            return safeError()(error);
          },
        );
        assert.equal(calls, 1);
      });
    }
  }

  for (const stage of ["rpc", "download", "upload"]) {
    test(`${stage} refuses redirects without following or leaking credentials`, async (t) => {
      const calls = [];
      t.mock.method(globalThis, "fetch", async (url, options) => {
        calls.push(url);
        assert.equal(new URL(url).origin, ORIGIN);
        assert.equal(options.redirect, "error");
        if (stage === "rpc" || url !== ORIGIN + "/mcp") {
          throw new TypeError(
            `redirect to https://evil.example.org/?key=${KEY}`,
          );
        }
        return reply({
          result: { content: [{ type: "text", text: ORIGIN + "/transfer" }] },
        });
      });
      const client = new OverleafClient({ serverUrl: ORIGIN, key: KEY });
      const operation =
        stage === "rpc"
          ? client.listProjects()
          : stage === "download"
            ? client.download(PROJECT)
            : client.putFile(PROJECT, "x.tex", Buffer.from("private"));
      await assert.rejects(operation, safeError());
      assert.equal(calls.length, stage === "rpc" ? 1 : 2);
    });
  }

  for (const form of ["rpc error", "tool error"]) {
    test(`a ${form} answer cannot echo the access key into an error`, async (t) => {
      const body =
        form === "rpc error"
          ? { error: { message: `refused ${KEY}` } }
          : {
              result: {
                isError: true,
                content: [{ type: "text", text: `refused ${KEY}` }],
              },
            };
      t.mock.method(globalThis, "fetch", async () => reply(body));
      const client = new OverleafClient({ serverUrl: ORIGIN, key: KEY });
      await assert.rejects(client.listProjects(), safeError());
    });
  }

  test("valid stored and deflated ZIPs reach the download parser", async (t) => {
    for (const deflate of [false, true]) {
      const client = downloadClient(
        t,
        zipFile("main.tex", "hello\n", deflate).buffer,
      );
      assert.deepEqual(
        await client.download(PROJECT),
        new Map([["main.tex", Buffer.from("hello\n")]]),
      );
    }
  });

  for (const kind of [
    "no directory",
    "truncated directory",
    "CRC mismatch",
    "ZIP64",
    "over 1 GiB",
    "deflate exceeds declared size",
  ]) {
    test(`download rejects damaged or huge ZIP: ${kind}`, async (t) => {
      const deflate = kind === "deflate exceeds declared size";
      const zip = zipFile(
        "main.tex",
        deflate ? "x".repeat(65536) : "hello\n",
        deflate,
      );
      let buffer = zip.buffer;
      if (kind === "no directory") buffer = Buffer.from("not a ZIP");
      if (kind === "truncated directory")
        buffer.writeUInt32LE(buffer.length - 10, buffer.length - 6);
      if (kind === "CRC mismatch") buffer[zip.central + 16] ^= 0xff;
      if (kind === "ZIP64") buffer.writeUInt16LE(0xffff, buffer.length - 12);
      if (kind === "over 1 GiB")
        buffer.writeUInt32LE(1024 * 1024 * 1024 + 1, zip.central + 24);
      if (kind === "deflate exceeds declared size")
        buffer.writeUInt32LE(1, zip.central + 24);
      const client = downloadClient(t, buffer);
      await assert.rejects(client.download(PROJECT), OverleafClientError);
    });
  }
});

describe("hostile login and key pages", () => {
  test("credential-bearing addresses never echo secrets in validation errors", () => {
    for (const address of [
      `https://${KEY}:${SECRET}@tex.example.org`,
      `file:///${SECRET}`,
      `${SECRET} invalid`,
    ]) {
      assert.throws(
        () => normalizeAddress(address),
        safeError("address-invalid"),
      );
    }
  });

  for (const html of [
    `&lt;meta name="ol-csrfToken" content="${SECRET}"&gt;`,
    `<input name="ol-csrfToken" value="${SECRET}"><meta name="csrfToken"><p>${KEY}</p>`,
  ]) {
    test(`probe refuses fake Overleaf marker: ${html.slice(0, 28)}`, async () => {
      await assert.rejects(
        probeServer(ORIGIN, async (url) => reply(html, url)),
        safeError("server-not-overleaf"),
      );
    });
  }

  test("a foreign login page full of tokens cannot replace the original server's status check", async () => {
    const calls = [];
    const fetchFn = async (url) => {
      calls.push(url);
      if (url.endsWith("/login"))
        return reply(
          `<meta name="ol-csrfToken" content="${KEY}">`,
          "https://identity.example.org/login",
        );
      assert.equal(url, ORIGIN + "/status");
      return reply(`${SECRET} unavailable`, url, 503);
    };
    await assert.rejects(
      probeServer(ORIGIN, fetchFn),
      safeError("server-not-overleaf"),
    );
    assert.deepEqual(calls, [ORIGIN + "/login", ORIGIN + "/status"]);
  });

  test("probe and account redirect-loop failures redact server-supplied secrets", async () => {
    const loop = async () => {
      throw new TypeError(`redirect count exceeded ${KEY} ${SECRET}`);
    };
    await assert.rejects(
      probeServer(ORIGIN, loop),
      safeError("server-unreachable"),
    );
    await assert.rejects(
      account(loop).isSignedIn(),
      safeError("server-unreachable"),
    );
    await assert.rejects(
      account(loop).createSyncKey(),
      safeError("server-unreachable"),
    );
  });

  test("HTML projects answers with fake tokens and keys never count as a signed-in account", async () => {
    const html = `<meta name="ol-csrfToken" content="${SECRET}"><input name="form_token" value="fake"><pre>${KEY}</pre>`;
    const user = account(async () => reply(html));
    assert.equal(await user.isSignedIn(), false);
    await assert.rejects(user.listProjects(), safeError("signed-out"));
  });

  test("the genuine key form decodes its token and posts only to its own origin", async () => {
    const calls = [];
    const user = account(async (url, options) => {
      calls.push([url, options]);
      if (options?.method !== "POST") {
        return reply(
          '<form action="/mcp/keys" method="post"><input name="form_token" value="a&amp;&quot;&lt;&#39;"></form>',
        );
      }
      assert.equal(url, ORIGIN + "/mcp/keys");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.Origin, ORIGIN);
      assert.equal(options.body.get("form_token"), "a&\"<'");
      assert.equal(options.body.get("name"), "Desktop app");
      return reply(`<main><code>${KEY}</code></main>`);
    });
    assert.equal(await user.createSyncKey(), KEY);
    assert.equal(calls.length, 2);
  });

  test("key creation rejects a page without a token before posting", async () => {
    let posts = 0;
    const html = `<p>${KEY}</p>`;
    const user = account(async (_url, options) => {
      if (options?.method === "POST") {
        posts++;
        return reply(`<code>${KEY}</code>`);
      }
      return reply(html);
    });
    await assert.rejects(user.createSyncKey(), safeError("key-failed"));
    assert.equal(posts, 0);
  });

  for (const [kind, html] of [
    ["short key", `olmcp_${"a".repeat(63)}`],
    ["wrong prefix", `other_${"a".repeat(64)}`],
    ["nonhex key", `olmcp_${"g".repeat(64)}`],
    ["overlong key", KEY + "b"],
    ["embedded key", "prefix" + KEY],
  ]) {
    test(`key creation rejects ${kind}`, async () => {
      const user = account(async (_url, options) =>
        reply(
          options?.method === "POST"
            ? html
            : '<input name="form_token" value="valid">',
        ),
      );
      await assert.rejects(user.createSyncKey(), safeError("key-failed"));
    });
  }

  test("keys embedded in failed HTTP answer pages never become a valid new key", async () => {
    const user = account(async (_url, options) =>
      reply(
        options?.method === "POST"
          ? `error: ${KEY} ${SECRET}`
          : '<input name="form_token" value="valid">',
        ORIGIN + "/mcp/keys",
        options?.method === "POST" ? 500 : 200,
      ),
    );
    await assert.rejects(user.createSyncKey(), safeError("key-failed"));
  });

  test("key-page body read failures cannot leak keys or page contents", async () => {
    const user = account(async () => ({
      text: async () => {
        throw new Error(`${KEY} ${SECRET}`);
      },
    }));
    await assert.rejects(user.createSyncKey(), safeError("server-unreachable"));
  });

  test("coded key-page body failures cannot leak keys or page contents", async () => {
    const user = account(async () => ({
      text: async () => {
        throw Object.assign(new Error(`${KEY} ${SECRET}`), {
          code: "ECONNRESET",
        });
      },
    }));
    await assert.rejects(user.createSyncKey(), safeError("server-unreachable"));
  });
});

// The fake transport obeys aborts, just as fetch does. Cleanup releases missing deadlines.
function endlessReply(t, phase) {
  let release;
  const fetchFn = async (url, options = {}) => {
    const pending = () =>
      new Promise((_resolve, reject) => {
        release = () => reject(new Error(`${KEY} ${SECRET}`));
        if (options.signal?.aborted) release();
        else options.signal?.addEventListener("abort", release, { once: true });
      });
    if (phase === "fetch") return pending();
    return { ...reply("", url), text: pending, json: pending };
  };
  t.after(() => release?.());
  return fetchFn;
}

async function deadline(t, operation) {
  let settled = false;
  const result = operation.then(
    (value) => {
      settled = true;
      return { value };
    },
    (error) => {
      settled = true;
      return { error };
    },
  );
  await flush();
  t.mock.timers.tick(9999);
  await flush();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(settled, true, "request must finish at the 10-second deadline");
  return result;
}

describe("endless server answers", () => {
  for (const phase of ["fetch", "body"]) {
    test(`probe aborts an endless login ${phase} after ten seconds`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const result = await deadline(
        t,
        probeServer(ORIGIN, endlessReply(t, phase)),
      );
      safeError("server-unreachable")(result.error);
    });
    for (const method of [
      "isSignedIn",
      "listProjects",
      "createSyncKey",
      "signOut",
    ]) {
      test(`account ${method} aborts an endless ${phase} after ten seconds`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const user = account(endlessReply(t, phase));
        const result = await deadline(t, user[method]());
        if (method === "signOut") assert.equal(result.error, undefined);
        else safeError("server-unreachable")(result.error);
      });
    }
  }

  for (const path of ["/status", "/mcp/health"]) {
    test(`probe aborts an endless ${path} body and finishes with its fallback`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const endless = endlessReply(t, "body");
      const calls = [];
      const fetchFn = async (url, options) => {
        calls.push(url);
        if (url === ORIGIN + path) return endless(url, options);
        assert.equal(url, ORIGIN + "/login");
        return reply(
          '<meta name="ol-csrfToken" content="valid">',
          path === "/status" ? "https://identity.example.org/login" : url,
        );
      };
      const result = await deadline(t, probeServer(ORIGIN, fetchFn));
      if (path === "/status") safeError("server-not-overleaf")(result.error);
      else assert.deepEqual(result.value, { origin: ORIGIN, sync: "missing" });
      assert.deepEqual(calls, [ORIGIN + "/login", ORIGIN + path]);
    });
  }

  for (const method of ["createSyncKey", "signOut"]) {
    for (const phase of method === "signOut" ? ["fetch"] : ["fetch", "body"]) {
      test(`account ${method} aborts an endless POST ${phase}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const endless = endlessReply(t, phase);
        let posts = 0;
        const user = account(async (url, options) => {
          if (options?.method === "POST") {
            posts++;
            return endless(url, options);
          }
          return reply(
            method === "createSyncKey"
              ? '<input name="form_token" value="valid">'
              : '<meta name="ol-csrfToken" content="valid">',
          );
        });
        const result = await deadline(t, user[method]());
        assert.equal(posts, 1);
        if (method === "signOut") assert.equal(result.error, undefined);
        else safeError()(result.error);
      });
    }
  }
});
