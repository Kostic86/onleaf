"use strict";
/*
 * Talks to an Overleaf server through its overleaf-mcp service
 * (github.com/Kostic86/overleaf-mcp). Runs in the main process; the editor
 * windows stay cut off from the network.
 */
const zlib = require("node:zlib");

const CALL_TIMEOUT_MS = 60 * 1000;
const TRANSFER_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RATE_LIMIT_WAITS = 6;
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;

class OverleafClientError extends Error {
  /** @param {"auth"|"offline"|"stale"|"server"} kind */
  constructor(message, kind = "server") {
    super(message);
    this.kind = kind;
  }
}

const CRC_FLAG_UTF8 = 0x800;

/** The files of a ZIP as Map path -> Buffer. */
function readZip(zip) {
  const broken = (why) =>
    new OverleafClientError(`The server sent a damaged ZIP (${why}).`);
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw broken("no directory");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw broken("ZIP64");
  const files = new Map();
  let unpacked = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) {
      throw broken("directory entry");
    }
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip
      .subarray(at + 46, at + 46 + nameLength)
      .toString(flags & CRC_FLAG_UTF8 ? "utf8" : "latin1");
    at +=
      46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (name.endsWith("/")) continue;
    unpacked += size;
    if (unpacked > MAX_UNPACKED_BYTES) throw broken("too large");
    if (local + 30 > zip.length) throw broken("file entry");
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const packed = zip.subarray(start, start + packedSize);
    let data;
    try {
      if (method === 0) data = Buffer.from(packed);
      else if (method === 8) {
        data = zlib.inflateRawSync(packed, {
          maxOutputLength: Math.max(size, 1),
        });
      }
    } catch (error) {
      throw broken(error.message);
    }
    if (!data || data.length !== size || zlib.crc32(data) !== crc) {
      throw broken(name);
    }
    files.set(name, data);
  }
  return files;
}

/** An error of JSON.parse would quote the server's text. */
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new OverleafClientError("The server's answer was not readable.");
  }
}

class OverleafClient {
  constructor({ serverUrl, key, wait }) {
    this.serverUrl = serverUrl.replace(/\/$/, "");
    this.key = key;
    this.wait = wait || ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.nextId = 1;
  }

  async _fetch(url, options, timeoutMs) {
    // Links come from the server's answers: never follow them elsewhere.
    if (new URL(url).origin !== new URL(this.serverUrl).origin) {
      throw new OverleafClientError(
        "The server sent a link to another address.",
      );
    }
    let response;
    try {
      response = await fetch(url, {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new OverleafClientError(
        `${new URL(this.serverUrl).host} cannot be reached (${error.cause?.code || error.name}).`,
        "offline",
      );
    }
    if (response.status === 401) {
      throw new OverleafClientError(
        "The access key is not valid (any more).",
        "auth",
      );
    }
    if (!response.ok) {
      throw new OverleafClientError(`The server answered ${response.status}.`);
    }
    return response;
  }

  /** These texts are shown, and end up in screenshots and reports. */
  _hideKey(text) {
    return String(text).replaceAll(this.key, "…");
  }

  async _ask(method, params) {
    const response = await this._fetch(
      `${this.serverUrl}/mcp`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.key}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: this.nextId++,
          method,
          params,
        }),
      },
      CALL_TIMEOUT_MS,
    );
    try {
      return await response.json();
    } catch {
      throw new OverleafClientError("The server's answer was not readable.");
    }
  }

  /**
   * Call a tool; returns its text. With `checked`, the call rests on a state of
   * the server that was just checked: after a wait it has to be checked again.
   */
  async call(name, args, options) {
    return (await this.callTool(name, args, options))
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  }

  /** The same with everything that came back, also pictures. */
  async callTool(name, args, { checked = false } = {}) {
    for (let waits = 0; ; waits++) {
      const answer = await this._ask("tools/call", { name, arguments: args });
      if (answer.error) {
        throw new OverleafClientError(this._hideKey(answer.error.message));
      }
      const content = answer.result?.content || [];
      if (!answer.result?.isError) return content;
      const text = content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      if (/\bcalls per minute\b/.test(text) && waits < MAX_RATE_LIMIT_WAITS) {
        const seconds = Number(/(\d+) seconds?/.exec(text)?.[1]) || 15;
        await this.wait((seconds + 1) * 1000);
        if (checked) throw new OverleafClientError("had to wait", "stale");
        continue;
      }
      // edit_file: the text was changed on the server since it was read
      const stale = /it must occur exactly once/.test(text);
      throw new OverleafClientError(
        this._hideKey(text),
        stale ? "stale" : "server",
      );
    }
  }

  async listProjects() {
    return parse(await this.call("list_projects", {}));
  }

  /** { access, entries: Map path -> "doc" | "file" | "folder" } */
  async getProject(project) {
    const { access, entries } = parse(
      await this.call("list_files", { project }),
    );
    return {
      access,
      entries: new Map(entries.map(({ type, path }) => [path, type])),
    };
  }

  /**
   * The newest changes, also just typed ones: { version, lines }, newest line
   * first. Takes a fraction of a second.
   */
  /** All tools that this server has, as it describes them. */
  async tools() {
    const answer = await this._ask("tools/list", {});
    return answer.result?.tools ?? [];
  }

  async toolNames() {
    return (await this.tools()).map(({ name }) => name);
  }

  /** A file behind a link of this server. */
  async fetchFile(url) {
    const response = await this._fetch(url, {}, TRANSFER_TIMEOUT_MS);
    return Buffer.from(await response.arrayBuffer());
  }

  async history(project, limit = 10) {
    const text = await this.call("list_history", { project, limit });
    const version = /current version v(\d+)/.exec(text)?.[1];
    if (!version)
      throw new OverleafClientError("The history was not readable.");
    const lines = text.split("\n").filter((line) => /^v\d+ → v\d+/.test(line));
    return { version: Number(version), lines };
  }

  async readDocument(project, path) {
    const answer = await this.call("read_file", { project, path });
    // "<path> (<n> lines)", an empty line, the text
    const at = answer.indexOf("\n\n");
    const count = /\((\d+) lines\)$/.exec(answer.slice(0, at))?.[1];
    const text = answer.slice(at + 2);
    if (at === -1 || Number(count) !== text.split("\n").length) {
      throw new OverleafClientError(`${path} was not readable.`);
    }
    return text;
  }

  /** The project's current files as Map path -> Buffer. */
  async download(project) {
    const link = await this.call("get_download_link", { project, kind: "zip" });
    const response = await this._fetch(link.trim(), {}, TRANSFER_TIMEOUT_MS);
    let zip;
    try {
      zip = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new OverleafClientError("The download was interrupted.", "offline");
    }
    return readZip(zip);
  }

  /** Change an existing document; merged with what others type meanwhile. */
  /** `suggest`: as tracked changes, for the authors to accept or reject. */
  async editDocument(project, path, edits, suggest = false) {
    await this.call("edit_file", {
      project,
      path,
      edits,
      ...(suggest ? { track_changes: true } : {}),
    });
  }

  /** Create or replace a file as a whole. */
  async putFile(project, path, buffer) {
    const link = await this.call(
      "create_upload_link",
      { project, path },
      { checked: true },
    );
    await this._fetch(
      link.trim(),
      {
        method: "PUT",
        body: buffer,
        headers: { "Content-Type": "application/octet-stream" },
      },
      TRANSFER_TIMEOUT_MS,
    );
  }

  /** Create a text file, or fill an existing empty one. */
  async writeText(project, path, content) {
    await this.call(
      "write_file",
      { project, path, content },
      { checked: true },
    );
  }

  async deleteFile(project, path) {
    await this.call("delete_file", { project, path }, { checked: true });
  }
}

module.exports = { OverleafClient, OverleafClientError, readZip };
