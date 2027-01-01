"use strict";
/*
 * The tools of overleaf-mcp as buttons: the app calls them itself, with the
 * key it has for the server. No AI is involved.
 */
const fs = require("node:fs");
const Path = require("node:path");
const { app, dialog, shell } = require("electron");
const { present } = require("./present");

/** group -> tools. `ask`: what the user fills in first. */
const GROUPS = {
  literature: [
    { name: "check_bibliography" },
    { name: "complete_references" },
    { name: "add_reference", ask: { input: "doi" } },
  ],
  zotero: [
    { name: "search_zotero", ask: { input: "query" } },
    { name: "compare_with_zotero", ask: { select: "collection" } },
  ],
  check: [
    { name: "check_submission", ask: { select: "venue" } },
    { name: "lint_latex" },
    { name: "word_count" },
  ],
  versions: [
    { name: "label_version", ask: { input: "label" } },
    { name: "create_diff_pdf", ask: { select: "version" } },
  ],
  exchange: [
    { name: "list_comments" },
    { name: "export_docx" },
    { name: "import_docx", ask: { file: "docx" } },
  ],
};

const INPUT = {
  check_bibliography: () => ({}),
  complete_references: () => ({}),
  add_reference: (doi) => ({ dois: doi.split(/[\s,;]+/).filter(Boolean) }),
  search_zotero: (query) => ({ query, limit: 20 }),
  compare_with_zotero: (collection) => ({ collection, max: 200 }),
  check_submission: (venue) => (venue ? { venue } : {}),
  lint_latex: () => ({}),
  word_count: () => ({}),
  label_version: (name) => ({ name }),
  create_diff_pdf: (version) => ({
    from: /^\d+$/.test(version) ? Number(version) : version,
  }),
  list_comments: () => ({}),
  export_docx: () => ({}),
};

/** A name that LaTeX can include and that nothing in the project has. */
function freeStem(name, entries) {
  const base =
    name
      .normalize("NFKD")
      .replace(/ß/g, "ss")
      .replace(/\p{M}/gu, "")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "word";
  const taken = new Set([...entries.keys()].map((path) => path.toLowerCase()));
  for (let n = 1; ; n++) {
    const stem = n === 1 ? base : `${base}-${n}`;
    const own = [".tex", ".bib", "-media", ".docx"];
    if (own.every((end) => !taken.has((stem + end).toLowerCase()))) return stem;
  }
}

class ProjectTools {
  constructor(desktop) {
    this.desktop = desktop;
    /** server address -> names of its tools */
    this.known = new Map();
  }

  _client(rootPath) {
    return this.desktop.overleaf.clientFor(rootPath);
  }

  /** What this folder's server offers: [{ group, tools }], or a reason. */
  async available(rootPath) {
    const t = (key) => this.desktop.live.t(key);
    if (!this.desktop.overleaf.linkOf(rootPath))
      return { none: t("tools-local") };
    try {
      const client = this._client(rootPath);
      if (!this.known.has(client.serverUrl)) {
        this.known.set(client.serverUrl, new Set(await client.toolNames()));
      }
      const names = this.known.get(client.serverUrl);
      const groups = Object.entries(GROUPS)
        .map(([group, tools]) => ({
          title: t(`group-${group}`),
          tools: tools
            .filter(({ name }) => names.has(name))
            .map(({ name, ask }) => ({
              name,
              title: t(`tool-${name}`),
              about: t(`about-${name}`),
              ask: ask && {
                ...ask,
                label: ask.file ? "" : t(`ask-${ask.input ?? ask.select}`),
              },
            })),
        }))
        .filter(({ tools }) => tools.length > 0);
      return { groups };
    } catch (error) {
      return { none: this._error(error) };
    }
  }

  _error(error) {
    const t = (key) => this.desktop.live.t(key);
    if (error.kind === "offline") return t("tools-offline");
    if (error.kind === "auth") return t("tools-auth");
    return error.message;
  }

  /** What can be chosen: [{ value, label }] */
  async choices(rootPath, what) {
    const client = this._client(rootPath);
    const { projectId } = this.desktop.overleaf.linkOf(rootPath);
    if (what === "venue") {
      const { venues } = JSON.parse(await client.call("venue_profile", {}));
      return [
        { value: "", label: this.desktop.live.t("no-venue") },
        ...venues.map(({ id, name }) => ({ value: id, label: name })),
      ];
    }
    if (what === "collection") {
      const [own] = JSON.parse(await client.call("list_zotero_libraries", {}));
      return own.collections
        .filter(({ items }) => items > 0)
        .map(({ path, items }) => ({
          value: path,
          label: `${path} (${items})`,
        }));
    }
    if (what === "version") {
      const { lines } = await client.history(projectId, 60);
      return lines.flatMap((line) => {
        const match = /^v\d+ → v(\d+) {2}(\S+ \S+) UTC {2}(.*)$/.exec(line);
        if (!match) return [];
        const label = /\[label "(.*?)"/.exec(match[3])?.[1];
        return {
          value: match[1],
          label: `${match[2]}  ${label ?? match[3]}`.slice(0, 110),
        };
      });
    }
    return [];
  }

  async run(rootPath, name, value) {
    const { live, overleaf } = this.desktop;
    const t = (key, values) => live.t(key, values);
    try {
      if (!INPUT[name]) throw new Error(`unknown tool ${name}`);
      // What was typed on this Mac has to be there first.
      if (live.modeOf(rootPath).mode === "local") {
        await overleaf.syncSilently(rootPath).catch(() => {});
      }
      const { projectId } = overleaf.linkOf(rootPath);
      const text = await this._client(rootPath).call(name, {
        project: projectId,
        ...INPUT[name](String(value ?? "").trim()),
      });
      return present(name, text, t);
    } catch (error) {
      return { failed: this._error(error) };
    }
  }

  /** Let the user choose a Word file; null if they do not. */
  async importWord(rootPath, win) {
    const t = (key, values) => this.desktop.live.t(key, values);
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        filters: [{ name: "Word", extensions: ["docx"] }],
        properties: ["openFile"],
      });
      if (canceled) return null;
      const client = this._client(rootPath);
      const { overleaf } = this.desktop;
      const { projectId } = overleaf.linkOf(rootPath);
      const content = fs.readFileSync(filePaths[0]);
      const { entries } = await client.getProject(projectId);
      const stem = freeStem(Path.parse(filePaths[0]).name, entries);
      await client.putFile(projectId, `${stem}.docx`, content);
      const answer = JSON.parse(
        await client.call("import_docx", {
          project: projectId,
          path: `${stem}.docx`,
          target: `${stem}.tex`,
        }),
      );
      await overleaf.syncSilently(rootPath).catch(() => {});
      return {
        headline: t("import-done", { name: `${stem}.tex` }),
        good: true,
        facts: [],
        sections: [
          {
            title: t("import-files"),
            count: answer.written.length,
            open: true,
            items: answer.written.map((text) => ({ text, places: [] })),
          },
        ],
        notes: [answer.notes, answer.warnings]
          .flat()
          .filter((note) => typeof note === "string"),
      };
    } catch (error) {
      return { failed: this._error(error) };
    }
  }

  async addFromZotero(rootPath, { item, library }) {
    try {
      const { projectId } = this.desktop.overleaf.linkOf(rootPath);
      await this._client(rootPath).call("import_from_zotero", {
        project: projectId,
        items: [String(item)],
        ...(library && library !== "My Library"
          ? { library: String(library) }
          : {}),
      });
      return {};
    } catch (error) {
      return { failed: this._error(error) };
    }
  }

  /** Save a file that a tool made, and show it. */
  async save(rootPath, { url, name }) {
    try {
      const content = await this._client(rootPath).fetchFile(url);
      const project = this.desktop.overleaf.linkOf(rootPath).name;
      const safe = `${project} ${name}`.replace(/[/\\:\0]/g, "-");
      const {
        dir,
        ext,
        name: base,
      } = Path.parse(Path.join(app.getPath("downloads"), Path.basename(safe)));
      let file = Path.join(dir, base + ext);
      for (let n = 2; fs.existsSync(file); n++) {
        file = Path.join(dir, `${base} ${n}${ext}`);
      }
      fs.writeFileSync(file, content, { flag: "wx" });
      shell.showItemInFolder(file);
      return { saved: Path.basename(file) };
    } catch (error) {
      return { failed: this._error(error) };
    }
  }
}

module.exports = { ProjectTools, GROUPS, INPUT, freeStem };
