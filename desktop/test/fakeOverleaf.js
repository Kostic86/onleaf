"use strict";
// A small stand-in for overleaf-mcp: the tools the sync uses, over HTTP.
//   node test/fakeOverleaf.js [port] [--live]    runs it for trying out the app
const http = require("node:http");
const zlib = require("node:zlib");
const fs = require("node:fs");
const Path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { changedRanges } = require("../main/util/lineDiff");
const { requireVendored, vendoredPath } = require("../main/util/vendor");
const otText = requireVendored("sharejs/text.js");

const PROJECT_ID = "0123456789abcdef01234567";
const KEY = `olmcp_${"a".repeat(64)}`;
const CSRF = 'fake&csrf"token';
const FORM_TOKEN = 'fake&form"token';

function escapeHTML(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function reply(res, status, body, type = "text/html; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function redirect(res, path) {
  res.writeHead(302, { Location: path });
  res.end();
}

// Diff characters so edits at separate places on the same line stay separate.
function diffText(oldText, newText) {
  const a = [...oldText];
  const b = [...newText];
  const offsets = [0];
  for (const char of a) offsets.push(offsets.at(-1) + char.length);
  return changedRanges(a, b)
    .reverse()
    .flatMap(({ a0, a1, b0, b1 }) => {
      const op = [];
      if (a1 > a0) op.push({ p: offsets[a0], d: a.slice(a0, a1).join("") });
      if (b1 > b0) op.push({ p: offsets[a0], i: b.slice(b0, b1).join("") });
      return op;
    });
}

function liveHTML(snapshot) {
  const helpers = fs.readFileSync(vendoredPath("sharejs/helpers.js"), "utf8");
  const text = fs.readFileSync(vendoredPath("sharejs/text.js"), "utf8");
  const libraries = `const otText = (() => {
    const helpers = (() => { const exports = {}; ${helpers}; return exports; })();
    const module = { exports: {} };
    const require = () => helpers;
    ${text}
    return module.exports;
  })();
  ${changedRanges.toString()}
  ${diffText.toString()}`;
  return fs
    .readFileSync(Path.join(__dirname, "fakeLivePage.html"), "utf8")
    .replace("/* FAKE_LIVE_LIBRARIES */", () => libraries)
    .replace("/* FAKE_LIVE_SNAPSHOT */", () =>
      JSON.stringify(snapshot).replaceAll("<", "\\u003c"),
    );
}

// Rules of the real server that the sync has to respect.
const IGNORED = /(^|\/)\.(?!latexmkrc$)|\.(aux|log|bbl|blg|gz|docx)$/i;
const ASTRAL = /[\u{10000}-\u{10ffff}]/u;

function makeZip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const packed = zlib.deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(zlib.crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.concat([
      Buffer.from("PK\x03\x04"),
      common,
      nameBytes,
      packed,
    ]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(
      Buffer.from("PK\x01\x02\x14\x00", "latin1"),
      common,
      tail,
      nameBytes,
    );
    parts.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

class FakeOverleaf {
  constructor(files = {}) {
    this.files = new Map();
    this.types = new Map();
    this.folders = new Set(); // stay when they are empty, as in Overleaf
    this.live = false;
    this.liveDocs = new Map();
    this.sessions = new Set();
    this.cutOff = false;
    for (const [path, content] of Object.entries(files))
      this.set(path, content);
    this.access = "owner";
    this.calls = [];
    /** Called before each tool: (name, args) => void; may change files or throw. */
    this.before = () => {};
  }

  set(path, content, change) {
    const what =
      this.types.get(path) === "doc" && typeof content === "string"
        ? "edited"
        : "added";
    this.log(`${what} ${path}`);
    if (this.folders.has(path)) throw new Error(`${path} is a folder`);
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++)
      this.folders.add(parts.slice(0, i).join("/"));
    this.files.set(path, Buffer.from(content));
    this.types.set(path, typeof content === "string" ? "doc" : "file");
    if (typeof content === "string") {
      let doc = this.liveDocs.get(path);
      if (!doc) {
        doc = {
          id: createHash("sha256").update(path).digest("hex").slice(0, 24),
          path,
          text: "",
          changes: [],
          seen: new Set(),
        };
        this.liveDocs.set(path, doc);
      }
      doc.changes.push({
        version: doc.changes.length + 1,
        id: change?.id || null,
        op: change?.op || diffText(doc.text, content),
      });
      if (change) doc.seen.add(change.id);
      doc.text = content;
    }
  }

  log(what) {
    this.history ||= [];
    this.version = (this.version || 0) + 1;
    this.history.unshift(
      `v${this.version - 1} → v${this.version}  2026-12-31 10:00 UTC  Clara: ${what}`,
    );
  }

  remove(path) {
    this.files.delete(path);
    this.types.delete(path);
    this.log(`deleted ${path}`);
  }

  text(path) {
    return this.files.get(path)?.toString("utf8");
  }

  liveSnapshot() {
    const path =
      this.types.get("main.tex") === "doc"
        ? "main.tex"
        : [...this.types].find(([, type]) => type === "doc")?.[0];
    const doc = this.liveDocs.get(path);
    if (!doc) return null;
    return {
      docId: doc.id,
      name: doc.path,
      text: doc.text,
      version: doc.changes.length,
      readOnly: this.readOnly(),
      endpoint: `/project/${PROJECT_ID}/live?doc=${doc.id}`,
      docs: [...this.liveDocs.values()]
        .filter(({ path }) => this.types.get(path) === "doc")
        .map(({ id, path }) => [id, path]),
    };
  }

  readOnly() {
    return this.access !== "owner" && this.access !== "readAndWrite";
  }

  liveUpdate(docId, version, change) {
    const doc = [...this.liveDocs.values()].find((item) => item.id === docId);
    if (!doc || this.types.get(doc.path) !== "doc")
      throw new Error("Document not found");
    if (
      !Number.isInteger(version) ||
      version < 0 ||
      version > doc.changes.length
    ) {
      throw new Error("Invalid document version");
    }
    if (change && !doc.seen.has(change.id)) {
      if (this.readOnly()) throw new Error("Document is read only");
      if (
        typeof change.id !== "string" ||
        !change.id ||
        !Array.isArray(change.op)
      ) {
        throw new Error("Invalid edit");
      }
      let op = change.op;
      for (const other of doc.changes.slice(version)) {
        op = otText.transform(op, other.op, "left");
      }
      const text = otText.apply(doc.text, op);
      this.set(doc.path, text, { id: change.id, op });
    }
    return {
      version: doc.changes.length,
      changes: doc.changes.slice(version),
      readOnly: this.readOnly(),
    };
  }

  page(req, res, url, body) {
    const path = url.pathname;
    if (path === "/mcp/health") {
      reply(res, 200, JSON.stringify({ ok: true }), "application/json");
      return true;
    }
    if (
      ![
        "/login",
        "/logout",
        "/status",
        "/user/projects",
        "/project",
        "/mcp/keys",
      ].includes(path) &&
      !path.startsWith("/project/")
    )
      return false;
    if (!this.live) {
      reply(res, 404, "Not found");
      return true;
    }
    const form = new URLSearchParams(body.toString("utf8"));
    const meta = `<meta name="ol-csrfToken" content="${escapeHTML(CSRF)}">`;
    if (path === "/status") {
      reply(res, 200, "web is alive", "text/plain");
      return true;
    }
    if (path === "/login") {
      if (req.method === "POST") {
        if (!form.get("email")?.trim() || form.get("password") !== "test") {
          reply(res, 401, "Invalid email or password");
          return true;
        }
        const session = randomUUID();
        this.sessions.add(session);
        res.setHeader(
          "Set-Cookie",
          `fake_session=${session}; Path=/; HttpOnly; SameSite=Lax`,
        );
        redirect(res, "/project");
      } else {
        reply(
          res,
          200,
          `<!doctype html>${meta}<title>Sign in</title>
          <form method="post" action="/login">
            <input type="hidden" name="_csrf" value="${escapeHTML(CSRF)}">
            <label>Email <input type="email" name="email" required autocomplete="username"></label>
            <label>Password <input type="password" name="password" required autocomplete="current-password"></label>
            <button type="submit">Sign in</button>
          </form>`,
        );
      }
      return true;
    }
    const session = /(?:^|;\s*)fake_session=([^;]+)/.exec(
      req.headers.cookie || "",
    )?.[1];
    if (!this.sessions.has(session)) {
      redirect(res, "/login");
      return true;
    }
    if (path === "/logout") {
      if (req.method === "POST" && form.get("_csrf") !== CSRF) {
        reply(res, 403, "Invalid form token");
        return true;
      }
      this.sessions.delete(session);
      res.setHeader(
        "Set-Cookie",
        "fake_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      );
      redirect(res, "/login");
    } else if (path === "/user/projects") {
      reply(
        res,
        200,
        JSON.stringify({
          projects: [
            {
              _id: PROJECT_ID,
              name: "Test: Paper/1",
              lastUpdated: "2026-12-31T10:00:00.000Z",
              archived: false,
              trashed: false,
            },
          ],
        }),
        "application/json",
      );
    } else if (path === "/project") {
      reply(
        res,
        200,
        `<!doctype html>${meta}<title>Projects</title>
        <a href="/project/${PROJECT_ID}">Test: Paper/1</a>`,
      );
    } else if (path === "/mcp/keys") {
      if (req.method === "GET") {
        reply(
          res,
          200,
          `<!doctype html><title>Sync keys</title>
          <form method="post" action="/mcp/keys">
            <input type="hidden" name="form_token" value="${escapeHTML(FORM_TOKEN)}">
            <label>Name <input name="name" value="Desktop app"></label>
            <button type="submit">Create key</button>
          </form>`,
        );
      } else if (
        req.method === "POST" &&
        form.get("form_token") === FORM_TOKEN
      ) {
        reply(
          res,
          200,
          `<!doctype html><title>Sync key created</title><code>${KEY}</code>`,
        );
      } else reply(res, 403, "Invalid form token");
    } else if (path === `/project/${PROJECT_ID}`) {
      const snapshot = this.liveSnapshot();
      reply(
        res,
        snapshot ? 200 : 404,
        snapshot ? liveHTML(snapshot) : "No text document",
      );
    } else if (path === `/project/${PROJECT_ID}/live`) {
      try {
        const change = req.method === "POST" ? JSON.parse(body) : null;
        const version = change
          ? change.version
          : Number(url.searchParams.get("since"));
        const updates = this.liveUpdate(
          url.searchParams.get("doc"),
          version,
          change,
        );
        reply(res, 200, JSON.stringify(updates), "application/json");
      } catch {
        reply(
          res,
          400,
          JSON.stringify({ error: "Invalid live update" }),
          "application/json",
        );
      }
    } else reply(res, 404, "Not found");
    return true;
  }

  tool(name, args) {
    this.calls.push({ name, args });
    this.before(name, args);
    const { path } = args;
    switch (name) {
      case "list_projects":
        return JSON.stringify([
          {
            id: PROJECT_ID,
            name: "Test: Paper/1",
            access: this.access,
            lastUpdated: "2026-12-31T10:00:00.000Z",
          },
        ]);
      case "list_files":
        return JSON.stringify({
          access: this.access,
          entries: [
            ...[...this.folders].map((p) => ({ path: p, type: "folder" })),
            ...[...this.types].map(([p, type]) => ({ path: p, type })),
          ],
        });
      case "list_history": {
        // The real history may lag behind a change for a moment.
        const hidden = this.lag > 0 ? 1 : 0;
        if (hidden) this.lag--;
        const lines = (this.history || []).slice(hidden, hidden + args.limit);
        return `History of "x", current version v${(this.version || 0) - hidden}:\n\n${lines.join("\n")}`;
      }
      case "read_file": {
        const old = this.oldReads > 0 && this.oldReads-- > 0;
        const text = old ? this.oldText : this.text(path);
        return `${path} (${text.split("\n").length} lines)\n\n${text}`;
      }
      case "get_download_link":
        return `${this.url}/zip`;
      case "create_upload_link":
        return `${this.url}/upload?path=${encodeURIComponent(path)}`;
      case "write_file":
        if (IGNORED.test(path)) throw new Error(`Overleaf rejected ${path}`);
        this.set(path, args.content);
        return "Updated";
      case "delete_file":
        if (this.folders.delete(path)) return "Deleted";
        if (!this.files.has(path)) throw new Error(`File not found: ${path}`);
        this.remove(path);
        return "Deleted";
      case "edit_file": {
        if (this.types.get(path) !== "doc")
          throw new Error("is not a text document");
        if (args.edits.length === 0)
          throw new Error("Invalid arguments: too few edits");
        if (ASTRAL.test(JSON.stringify(args.edits)))
          throw new Error("Invalid hash");
        if (args.track_changes) (this.suggested ??= []).push(path);
        let text = this.text(path);
        this.oldText = text;
        args.edits.forEach(({ old_text: oldText, new_text: newText }, i) => {
          const count = text.split(oldText).length - 1;
          const again = text.indexOf(oldText, text.indexOf(oldText) + 1);
          if (count !== 1 || again !== -1) {
            throw new Error(
              `Edit ${i + 1}: old_text occurs ${count} times, it must occur exactly once. Nothing was changed.`,
            );
          }
          const at = text.indexOf(oldText);
          text = text.slice(0, at) + newText + text.slice(at + oldText.length);
        });
        this.set(path, text);
        return "Applied";
      }
      case "check_bibliography":
        return JSON.stringify({
          counts: { entries: 2, citedKeys: 2 },
          undefinedCitations: [
            { key: "smiht", similar: ["smith"], usedAt: ["main.tex:5"] },
          ],
          unused: [{ key: "old2001", at: "refs.bib:9" }],
        });
      case "word_count":
        return JSON.stringify({ words: 5290, wordsInText: 5207 });
      case "label_version":
        this.label = args.name;
        return `Labelled as "${args.name}"`;
      case "list_tracked_changes":
        return JSON.stringify({
          changes: [
            {
              id: "c".repeat(24),
              file: "main.tex",
              line: 3,
              kind: "inserted",
              text: "clearly",
            },
          ],
        });
      case "reject_tracked_changes":
        return "Rejected 1 change in main.tex.";
      case "import_docx":
        this.set(args.target, "From Word.\n");
        return JSON.stringify({ written: [args.target], notes: ["A note."] });
      case "export_docx":
        return JSON.stringify({ link: `${this.url}/zip`, warnings: [] });
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  async start(port = 0) {
    this.cutOff = false;
    this.server = http.createServer(async (req, res) => {
      const chunks = [];
      try {
        for await (const chunk of req) chunks.push(chunk);
      } catch {
        return req.socket.destroy();
      }
      if (this.cutOff) return req.socket.destroy();
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, this.url);
      if (this.page(req, res, url, body)) return;
      if (url.pathname === "/zip") return res.end(makeZip(this.files));
      if (url.pathname === "/upload") {
        if (body.length === 0) {
          res.statusCode = 400;
          return res.end("Empty body");
        }
        this.set(url.searchParams.get("path"), body);
        return res.end("ok");
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.statusCode = 401;
        return res.end("{}");
      }
      let id, method, params;
      try {
        ({ id, method, params } = JSON.parse(body));
      } catch {
        return reply(res, 400, "Invalid request", "text/plain");
      }
      if (method === "tools/list") {
        const names = [
          "check_bibliography",
          "word_count",
          "label_version",
          "export_docx",
          "import_docx",
          "list_tracked_changes",
          "reject_tracked_changes",
          "delete_file",
        ];
        const text = { type: "string" };
        const tools = names.map((name) => ({
          name,
          inputSchema: {
            type: "object",
            properties: {
              project: text,
              path: text,
              name: text,
              change_ids: { type: "array", items: text },
            },
            required: ["project"],
          },
        }));
        res.setHeader("Content-Type", "application/json");
        return res.end(
          JSON.stringify({ jsonrpc: "2.0", id, result: { tools } }),
        );
      }
      let result;
      try {
        result = {
          content: [
            { type: "text", text: this.tool(params.name, params.arguments) },
          ],
        };
      } catch (error) {
        if (error.message === "DROP") return req.socket.destroy();
        result = {
          isError: true,
          content: [{ type: "text", text: error.message }],
        };
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
    this.server.on("connection", (socket) => {
      if (this.cutOff) socket.destroy();
    });
    await new Promise((done, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.removeListener("error", reject);
        done();
      });
    });
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }

  cut() {
    this.cutOff = true;
    this.server?.closeAllConnections();
  }

  restore() {
    this.cutOff = false;
  }
}

module.exports = { FakeOverleaf, PROJECT_ID, KEY };

if (require.main === module) {
  const fake = new FakeOverleaf({
    "main.tex":
      "\\documentclass{article}\n\\begin{document}\nHallo aus Overleaf.\n\n\\input{kapitel/eins}\n\\end{document}\n",
    "kapitel/eins.tex": "Erstes Kapitel.\n",
  });
  fake.live = process.argv.includes("--live");
  fake.start(Number(process.argv[2]) || 8099).then(() => {
    console.log(`${fake.url}\nkey: ${KEY}`);
  });
}
