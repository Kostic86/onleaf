"use strict";
// The answers of overleaf-mcp as lists, from samples of its real answers.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const strings = require("../main/tools/strings.json");
const { text } = require("../main/live/texts");
const { present, placeOf } = require("../main/tools/present");

const t = (key, values) => text("en", key, values);
const show = (name, answer) =>
  present(
    name,
    typeof answer === "string" ? answer : JSON.stringify(answer),
    t,
  );

test("both languages have the same texts", () => {
  assert.deepEqual(Object.keys(strings.de), Object.keys(strings.en));
  const values = (one) => one.match(/\{\w+\}/g) ?? [];
  for (const key of Object.keys(strings.en)) {
    assert.deepEqual(values(strings.de[key]), values(strings.en[key]), key);
  }
});

test("places: path, line and the words there", () => {
  assert.deepEqual(placeOf("a b/c.tex:12: some: words"), {
    path: "a b/c.tex",
    line: 12,
    text: "some: words",
  });
  assert.equal(placeOf("main.tex:7").line, 7);
  assert.equal(placeOf("no place"), null);
});

test("references: what is wrong, where, and what helps", () => {
  const good = show("check_bibliography", {
    counts: { entries: 45, citedKeys: 45 },
    result: "No problems found",
  });
  assert.equal(good.good, true);
  assert.deepEqual(good.facts, [
    ["Entries", 45],
    ["Cited", 45],
  ]);
  const bad = show("check_bibliography", {
    counts: { entries: 3, citedKeys: 2 },
    undefinedCitations: [
      { key: "smiht", similar: ["smith"], usedAt: ["main.tex:3"] },
    ],
    incomplete: [
      {
        key: "aal",
        type: "article",
        missing: ["journal", "year"],
        doi: "10.1/x",
        at: "refs.bib:9",
      },
    ],
    unused: ["old"],
    unusedTotal: 90,
  });
  assert.equal(bad.good, false);
  assert.deepEqual(
    bad.sections.map(({ title, count }) => [title, count]),
    [
      ["Cited, but without an entry", 1],
      ["Entries with missing details", 1],
      ["Never cited", 90],
    ],
  );
  const [[typo], [aal]] = bad.sections.map(({ items }) => items);
  assert.equal(typo.detail, "≈ smith");
  assert.deepEqual(typo.places, [
    { path: "main.tex", line: 3, text: undefined },
  ]);
  assert.equal(aal.detail, "article: journal, year");
  assert.equal(bad.next, "complete_references");
});

test("LaTeX mistakes: errors first", () => {
  const { sections } = show("lint_latex", [
    { problem: "tie", severity: "style", count: 43, places: ["m.tex:2: x"] },
    { problem: "label", severity: "error", count: 1, places: ["m.tex:5"] },
  ]);
  assert.deepEqual(
    sections.map(({ title, count }) => [title, count]),
    [
      ["label", 1],
      ["tie", 43],
    ],
  );
});

test("submission, comments and Zotero", () => {
  const submission = show("check_submission", {
    venue: { name: "CHI 2027", checked: "2026-12-31" },
    words: 5290,
    problems: [{ check: "length", message: "Too long", at: ["main.tex:24"] }],
  });
  assert.equal(submission.sections[0].items[0].text, "Too long");
  assert.match(submission.notes[0], /2026-12-31/);
  const comments = show("list_comments", [
    {
      file: "main.tex",
      line: 4,
      text: "quoted",
      messages: [{ author: "Clara", content: "Why?" }],
    },
  ]);
  assert.equal(comments.headline, "1 open comments");
  assert.equal(comments.sections[0].items[0].text, "Clara: Why?");
  const [{ items }] = show("search_zotero", [
    {
      library: "Group",
      total: 2,
      items: [
        { key: "A8QM62WR", title: "One", creators: "Aal", year: "2014" },
        { key: "B8QM62WR", title: "Two", inProject: "two2014" },
      ],
    },
  ]).sections;
  assert.deepEqual(items[0].add, { item: "A8QM62WR", library: "Group" });
  assert.equal(items[1].add, null);
});

test("files, plain answers and nonsense", () => {
  assert.deepEqual(show("export_docx", { link: "https://x/y" }).file, {
    url: "https://x/y",
    name: "paper.docx",
  });
  assert.equal(show("create_diff_pdf", { status: "failure" }).good, false);
  assert.equal(
    show("list_comments", "No open comments.").headline,
    "No open comments.",
  );
  for (const name of [
    "check_bibliography",
    "lint_latex",
    "word_count",
    "check_submission",
    "list_comments",
    "search_zotero",
    "compare_with_zotero",
    "create_diff_pdf",
    "export_docx",
    "add_reference",
    "unknown",
  ]) {
    for (const answer of ["", "null", "[]", "{}", "7", '{"a":[null]}']) {
      assert.equal(typeof show(name, answer).headline, "string", name);
    }
  }
});
