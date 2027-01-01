"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const Path = require("node:path");
const {
  piecesOf,
  piecesOfDiff,
  pieceOfNew,
  takeBack,
} = require("../main/ai/chat/changes");
const { Chat } = require("../main/ai/chat/Chat");
const { plainCommand } = require("../main/ai/chat/engines");

describe("changes of an AI tool", () => {
  const diff =
    "@@ -2,3 +2,3 @@\n \n-Drei vier.\n+Drei und vier.\n \n@@ -9,2 +9,3 @@\n Ende\n+Neu\n";

  test("a diff becomes pieces with the lines around them", () => {
    const pieces = piecesOfDiff(diff);
    assert.deepEqual(
      pieces.map(({ before, after }) => [before, after]),
      [
        ["\nDrei vier.\n", "\nDrei und vier.\n"],
        ["Ende", "Ende\nNeu"],
      ],
    );
  });

  test("taking back leaves alone what others wrote meanwhile", () => {
    const pieces = piecesOfDiff(diff);
    const now = "Clara.\n\nDrei und vier.\n\nClara auch.\nEnde\nNeu\nx";
    assert.equal(
      takeBack(now, pieces),
      "Clara.\n\nDrei vier.\n\nClara auch.\nEnde\nx",
    );
  });

  test("no guessing: changed since, or there twice", () => {
    const pieces = piecesOf([{ lines: ["-a", "+b"] }]);
    assert.equal(takeBack("c", pieces), null);
    assert.equal(takeBack("b\nx\nb", pieces), null);
    assert.equal(takeBack("b", pieces), "a");
    assert.equal(takeBack("x\n", pieceOfNew("x\n")), null);
  });

  test("a second change right beside it does not keep the first from going back", () => {
    const first = piecesOf([{ lines: [" a", "-one", "+eins", " b", " two"] }]);
    assert.equal(takeBack("a\neins\nb\nzwei", first), "a\none\nb\nzwei");
    // but the changed lines themselves have to be there, and only once
    assert.equal(takeBack("x\neins\ny\neins", first), null);
    const gone = piecesOf([{ lines: [" a", "-one", " b"] }]);
    assert.equal(takeBack("a\nb\nc", gone), "a\none\nb\nc");
    assert.equal(takeBack("a\nx\nc", gone), null);
  });

  test("the shell around a command is not shown", () => {
    assert.equal(plainCommand("/bin/zsh -lc 'touch x'"), "touch x");
    assert.equal(plainCommand("/bin/zsh -lc pwd"), "pwd");
    assert.equal(plainCommand("touch x"), "touch x");
  });
});

/** A stand-in for a tool: answers each line that comes in from a script. */
async function makeChat(t, id, script, onServer) {
  const root = fs.realpathSync(fs.mkdtempSync(Path.join(os.tmpdir(), "chat-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paper = Path.join(root, "paper");
  fs.mkdirSync(paper);
  fs.writeFileSync(
    Path.join(paper, "main.tex"),
    "Eins.\r\n\r\nDrei und vier.\r\n",
  );
  const path = Path.join(root, "tool");
  fs.writeFileSync(
    path,
    `#!${process.execPath}
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const log = (m) => require("fs").appendFileSync(${JSON.stringify(Path.join(root, "log"))}, JSON.stringify(m) + "\\n");
log(process.argv.slice(2));
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line); log(m);
  (${script})(m, out);
});`,
    { mode: 0o755 },
  );
  const events = [];
  let changed = 0;
  const chat = new Chat({
    id,
    path,
    rootPath: paper,
    env: process.env,
    folders: {
      exclusive: (_root, work) => work(),
      filesChanged: () => changed++,
    },
    paper: onServer,
    emit: (event) => events.push(event),
  });
  t.after(() => chat.stop());
  await chat.start();
  const wait = async (type) => {
    for (let i = 0; i < 500; i++) {
      const at = events.findIndex((event) => event.type === type);
      if (at !== -1) return events.splice(0, at + 1).at(-1);
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error(`no ${type}: ${JSON.stringify(events)}`);
  };
  const log = () =>
    fs
      .readFileSync(Path.join(root, "log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const text = () => fs.readFileSync(Path.join(paper, "main.tex"), "utf8");
  return { chat, wait, log, text, changes: () => changed };
}

const LINES = [" Eins.", " ", "-Drei vier.", "+Drei und vier."];

test("Claude Code: text, a question, a change, and back again", async (t) => {
  const { chat, wait, log, text, changes } = await makeChat(
    t,
    "claude",
    `(m, out) => {
      if (m.type === "user") {
        out({ type: "stream_event", event: { type: "message_start", message: { id: "a" } } });
        out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Gern." } } });
        out({ type: "stream_event", parent_tool_use_id: "x", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "leise" } } });
        out({ type: "assistant", message: { content: [{ type: "tool_use", id: "r", name: "Read", input: { file_path: process.cwd() + "/main.tex" } }] } });
        out({ type: "control_request", request_id: "q", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm x" }, description: "Delete x" } });
      }
      if (m.type === "control_response") {
        out({ type: "assistant", message: { content: [{ type: "tool_use", id: "e", name: "Edit", input: {} }] } });
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "e" }] }, tool_use_result: { filePath: process.cwd() + "/main.tex", structuredPatch: [{ lines: ${JSON.stringify(LINES)} }] } });
        out({ type: "result", subtype: "success", result: "x" });
      }
    }`,
  );
  chat.send("Hallo", { path: "main.tex", line: 3, text: "vier" });
  assert.deepEqual(await wait("text"), {
    type: "text",
    id: "a:0",
    delta: "Gern.",
  });
  const step = await wait("step");
  assert.deepEqual(
    [step.kind, step.name, step.state],
    ["read", "main.tex", "running"],
  );
  const ask = await wait("ask");
  assert.deepEqual(
    [ask.kind, ask.detail, ask.reason],
    ["command", "rm x", "Delete x"],
  );
  chat.answer("unknown", true);
  chat.answer(ask.id, false);
  const change = await wait("change");
  assert.deepEqual([change.path, change.canUndo], ["main.tex", true]);
  assert.equal((await wait("end")).error, null);
  const [args, user, answer] = log();
  assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.equal(args[args.indexOf("--setting-sources") + 1], "user");
  assert.match(
    user.message.content,
    /<selection>\nvier\n<\/selection>\n\nHallo$/,
  );
  assert.equal(answer.response.response.behavior, "deny");
  assert.ok(chat.touched.has("main.tex"));
  assert.equal(await chat.undo(change.id), true);
  assert.equal(text(), "Eins.\r\n\r\nDrei vier.\r\n");
  assert.equal(changes(), 1);
  assert.equal(await chat.undo(change.id), false);
});

test("Codex: starts locked up, asks, changes", async (t) => {
  const { chat, wait, log } = await makeChat(
    t,
    "codex",
    `(m, out) => {
      if (m.method === "initialize") out({ id: m.id, result: {} });
      if (m.method === "thread/start") out({ id: m.id, result: { thread: { id: "t" } } });
      if (m.method === "turn/start") {
        out({ id: m.id, result: { turn: { id: "u" } } });
        out({ method: "item/agentMessage/delta", params: { itemId: "i", delta: "Ja" } });
        out({ id: 77, method: "item/tool/call", params: {} });
        out({ id: 78, method: "item/commandExecution/requestApproval", params: { command: "/bin/zsh -lc 'touch x'", reason: "Darf ich?" } });
      }
      if (m.id === 78) {
        out({ method: "item/completed", params: { item: { type: "fileChange", id: "f", status: "completed", changes: [{ path: process.cwd() + "/main.tex", kind: { type: "update" }, diff: "@@ -1 +1 @@\\n-Drei vier.\\n+Drei und vier.\\n" }] } } });
        out({ method: "turn/completed", params: { turn: { error: { message: "limit" } } } });
      }
    }`,
  );
  chat.send("Hallo", null);
  assert.equal((await wait("text")).delta, "Ja");
  const ask = await wait("ask");
  assert.deepEqual([ask.detail, ask.reason], ["touch x", "Darf ich?"]);
  chat.answer(ask.id, true);
  assert.equal((await wait("change")).path, "main.tex");
  assert.equal((await wait("end")).error, "limit");
  const sent = log();
  const start = sent.find((m) => m.method === "thread/start").params;
  assert.deepEqual(
    [start.sandbox, start.approvalPolicy],
    ["workspace-write", "on-request"],
  );
  assert.ok(sent.find((m) => m.id === 77).error); // what it does not know: no
  assert.equal(sent.find((m) => m.id === 78).result.decision, "accept");
});

test("everything allowed: open questions too, until it is taken back", () => {
  const answers = [];
  const events = [];
  const chat = Object.assign(Object.create(Chat.prototype), {
    asking: new Set(),
    allowsAll: false,
    emit: (event) => events.push(event.id ?? event.type),
    engine: { answer: (...args) => answers.push(args) },
  });
  const ask = (id) => chat._event({ type: "ask", id });
  ask("1");
  ask("2");
  chat.answer("1", false);
  chat.allowAll(true);
  ask("3");
  assert.deepEqual(answers, [
    ["1", false],
    ["2", true],
    ["3", true],
  ]);
  chat.allowAll(false);
  ask("4");
  assert.deepEqual(events, ["1", "2", "4"]); // 3 was never a question
  assert.equal(answers.length, 3);
  // What the end of the turn has closed is not allowed afterwards.
  chat._event({ type: "end", error: null });
  chat.allowAll(true);
  assert.equal(answers.length, 3);
});

for (const id of ["claude", "codex"]) {
  test(`${id}: gets the paper's tools, and no password on its command line`, async (t) => {
    const calls = [];
    const { chat, wait, log } = await makeChat(t, id, "() => {}", {
      projectId: "p",
      client: () => ({
        tools: async () => [{ name: "label_version" }],
        callTool: async (...args) => {
          calls.push(args);
          return [];
        },
      }),
      sync: async () => {},
    });
    const { token, url } = chat.paper;
    while (!fs.existsSync(chat.engine.path.replace(/tool$/, "log"))) {
      await new Promise((done) => setTimeout(done, 20));
    }
    const args = JSON.stringify(log()[0]);
    assert.ok(args.includes(url) && args.includes("PAPER_TOOLS_TOKEN"));
    assert.ok(!args.includes(token));
    const call = () =>
      fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          id: 1,
          method: "tools/call",
          params: { name: "label_version", arguments: { name: "x" } },
        }),
      }).then((answer) => answer.text());
    const first = call();
    chat.answer((await wait("ask")).id, true);
    await first;
    assert.equal(calls.length, 1);
    chat.allowAll(true); // also for these tools
    await call();
    assert.equal(calls.length, 2);
  });
}

test("a program that is not there or ends is told of", async (t) => {
  const { wait } = await makeChat(t, "codex", "() => process.exit(3)");
  assert.equal(typeof (await wait("gone")).error, "string");
});
