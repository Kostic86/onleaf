"use strict";
// What an AI tool gets of the server: the tools for one paper, no key, and
// nothing that others notice without a yes.
const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const { PaperTools, READING, WRITING } = require("../main/ai/chat/PaperTools");
const { OverleafClient } = require("../main/sync/OverleafClient");
const { FakeOverleaf, KEY, PROJECT_ID } = require("./fakeOverleaf");

let server, paper, asked, synced;
beforeEach(async () => {
  server = await new FakeOverleaf({ "main.tex": "Eins.\n" }).start();
  const client = new OverleafClient({ serverUrl: server.url, key: KEY });
  asked = [];
  synced = 0;
  paper = new PaperTools({
    projectId: PROJECT_ID,
    client: () => client,
    sync: async () => void synced++,
    emit: (event) => asked.push(event),
  });
  await paper.start();
});
afterEach(() => {
  paper.stop();
  server.stop();
});

/** As a program would do it; returns { status, message }. */
function send(method, params, { headers = {}, path = "/mcp", abort } = {}) {
  return new Promise((done, fail) => {
    const { hostname, port } = new URL(paper.url);
    const req = http.request(
      {
        ...{ hostname, port, path, method: "POST" },
        headers: { Authorization: `Bearer ${paper.token}`, ...headers },
      },
      async (res) => {
        let text = "";
        try {
          for await (const chunk of res) text += chunk;
        } catch {
          return done({ status: 0 });
        }
        const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
        done({ status: res.statusCode, message: data && JSON.parse(data) });
      },
    );
    req.on("error", (error) => (abort ? done({ status: 0 }) : fail(error)));
    abort?.then(() => req.destroy());
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  });
}
const call = async (name, args = {}, options) =>
  (await send("tools/call", { name, arguments: args }, options)).message
    ?.result;
const question = async () => {
  for (let i = 0; i < 300 && asked.length === 0; i++) {
    await new Promise((done) => setTimeout(done, 10));
  }
  return asked.shift();
};
const used = (name) => server.calls.filter((one) => one.name === name);

test("the list: what is allowed, without a choice of project", async () => {
  const { message } = await send("tools/list");
  const names = message.result.tools.map(({ name }) => name);
  assert.ok(names.includes("check_bibliography"));
  for (const no of ["delete_file", "export_docx", "import_docx"]) {
    assert.ok(!names.includes(no), no);
    assert.match((await call(no)).content[0].text, /There is no tool/);
  }
  for (const { inputSchema } of message.result.tools) {
    assert.equal(inputSchema.properties.project, undefined);
    assert.deepEqual(inputSchema.required, []);
  }
  assert.deepEqual(
    [...READING].filter((name) => WRITING.has(name)),
    [],
  );
});

test("reading is not asked, and always means this paper", async () => {
  const answer = await call("word_count", { project: "another paper" });
  assert.match(answer.content[0].text, /5290/);
  assert.equal(used("word_count")[0].args.project, PROJECT_ID);
  assert.deepEqual(asked, []);
  assert.equal(synced, 1); // the folder's changes are there first
});

test("writing waits for a yes; the question says what it is about", async () => {
  await call("list_tracked_changes");
  const ids = { change_ids: ["c".repeat(24)] };
  const first = call("reject_tracked_changes", ids);
  const ask = await question();
  assert.equal(ask.name, "reject_tracked_changes");
  assert.equal(ask.detail, "main.tex:3  + “clearly”");
  assert.equal(used("reject_tracked_changes").length, 0);
  paper.answer(ask.id, false);
  assert.match((await first).content[0].text, /The user said no/);
  assert.equal(used("reject_tracked_changes").length, 0);

  const second = call("reject_tracked_changes", ids);
  paper.answer((await question()).id, true);
  assert.match((await second).content[0].text, /Rejected 1/);
  assert.equal(used("reject_tracked_changes").length, 1);
});

test("a yes that comes too late does nothing", async () => {
  const ended = call("label_version", { name: "x" });
  const ask = await question();
  paper.cancel();
  await ended;
  assert.equal(paper.answer(ask.id, true), false);

  let leave;
  const abort = new Promise((done) => (leave = done));
  const gone = call("label_version", { name: "y" }, { abort });
  const other = await question();
  leave();
  await gone;
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(paper.answer(other.id, true), false);
  assert.equal(used("label_version").length, 0);
});

test("nobody else gets in, and the key stays in the app", async () => {
  for (const headers of [
    { Authorization: "" },
    { Authorization: `Bearer ${"0".repeat(64)}` },
    { Origin: "http://evil.example" },
    { Host: "evil.example" },
  ]) {
    const { status, message } = await send("tools/list", {}, { headers });
    assert.equal(status, 401, JSON.stringify(headers));
    assert.ok(!message);
  }
  assert.equal((await send("tools/list", {}, { path: "/x" })).status, 404);
  const everything = JSON.stringify([
    await send("initialize", {}),
    await send("tools/list"),
    await call("word_count"),
    await call("check_bibliography"),
  ]);
  assert.ok(!everything.includes(KEY) && !everything.includes("olmcp_"));
  const { port } = paper.server.address();
  assert.equal(paper.server.address().address, "127.0.0.1");
  paper.stop();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/mcp`));
});

describe("Word files", () => {
  const load = Module._load;
  Module._load = (name, ...rest) =>
    name === "electron" ? {} : load(name, ...rest);
  const { freeStem } = require("../main/tools/ProjectTools");
  Module._load = load;

  test("get a name for LaTeX that is not taken", () => {
    const names = (...paths) => new Map(paths.map((path) => [path, "doc"]));
    assert.equal(
      freeStem("Müller & Söhne (final)", names()),
      "Muller-Sohne-final",
    );
    assert.equal(freeStem("中文", names()), "word");
    assert.equal(freeStem("Draft", names("draft.tex")), "Draft-2");
    assert.equal(
      freeStem("Draft", names("Draft-media", "Draft-2.bib")),
      "Draft-3",
    );
  });
});
