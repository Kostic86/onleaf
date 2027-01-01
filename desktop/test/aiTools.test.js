"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const { toolsIn, environmentFor } = require("../main/ai/tools");

test("finds the installed tools, the first folder first", (t) => {
  const root = fs.mkdtempSync(Path.join(os.tmpdir(), "tools-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const [one, two] = ["one", "two"].map((name) => Path.join(root, name));
  for (const dir of [one, two]) fs.mkdirSync(dir);
  fs.writeFileSync(Path.join(two, "claude"), "", { mode: 0o755 });
  fs.writeFileSync(Path.join(one, "codex"), "", { mode: 0o755 });
  fs.writeFileSync(Path.join(two, "codex"), "", { mode: 0o755 });
  fs.writeFileSync(Path.join(one, "gemini"), "", { mode: 0o644 });
  fs.mkdirSync(Path.join(one, "opencode"));
  assert.deepEqual(
    toolsIn([Path.join(root, "missing"), one, two]).map(({ id, path }) => [
      id,
      path,
    ]),
    [
      ["claude", Path.join(two, "claude")],
      ["codex", Path.join(one, "codex")],
    ],
  );
});

test("the tool gets the user's environment and nothing of the app", () => {
  const env = environmentFor(
    {
      HOME: "/h",
      PATH: "/short",
      LOCALLEAF_USER_DATA: "x",
      ELECTRON_RUN_AS_NODE: "1",
      CLAUDECODE: "1",
      NODE_OPTIONS: "--inspect",
    },
    "/long",
  );
  assert.deepEqual(env, {
    LANG: "en_US.UTF-8",
    HOME: "/h",
    PATH: "/long",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  });
});

test("Claude Code and Codex are told to ask before they run commands", (t) => {
  const root = fs.mkdtempSync(Path.join(os.tmpdir(), "tools-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  for (const id of ["claude", "codex"]) {
    fs.writeFileSync(Path.join(root, id), "", { mode: 0o755 });
  }
  const [claude, codex] = toolsIn([root]).map(({ args }) => args.join(" "));
  assert.equal(claude, "--permission-mode acceptEdits");
  assert.ok(
    codex.startsWith(
      "--sandbox workspace-write --ask-for-approval on-request ",
    ),
  );
});
