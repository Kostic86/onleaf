"use strict";
/*
 * Turns the answers of overleaf-mcp into lists that can be shown: everything
 * here is text from the server and stays text.
 */

/** "a/b.tex:12: some words" -> { path, line, text } */
function placeOf(text) {
  const match = /^([^\n:]+):(\d+)(?::\s?([^]*))?$/.exec(String(text));
  return match && { path: match[1], line: Number(match[2]), text: match[3] };
}

const list = (value) =>
  value === undefined || value === null ? [] : [value].flat();

function itemOf(value) {
  if (typeof value !== "object") {
    const place = placeOf(value);
    return place
      ? { text: place.text || "", places: [place] }
      : { text: String(value), places: [] };
  }
  const places = [
    ...list(value.at),
    ...list(value.usedAt),
    ...list(value.places),
  ]
    .map(placeOf)
    .filter(Boolean);
  const keys = list(value.keys ?? value.entries).map((one) =>
    typeof one === "object" ? one.key : one,
  );
  const text =
    value.message ??
    value.key ??
    value.file ??
    value.title ??
    (keys.length > 0 ? keys.join(", ") : value.problem) ??
    "";
  const detail = [
    value.problem,
    value.reason,
    value.type && value.missing
      ? `${value.type}: ${list(value.missing).join(", ")}`
      : null,
    list(value.similar).length > 0
      ? `≈ ${list(value.similar).join(", ")}`
      : null,
    value.status,
  ]
    .filter((part) => part && part !== text)
    .join(" · ");
  return { text: String(text), detail, places };
}

const workOf = (work, library) => ({
  text: String(work.title ?? work.key),
  detail: [work.creators, work.year, work.in, library]
    .filter(Boolean)
    .join(" · "),
  places: [],
  add: work.inProject ? null : { item: work.key, library },
  note: work.inProject ? String(work.inProject) : null,
});

const BIBLIOGRAPHY = [
  "undefinedCitations",
  "missingBibFiles",
  "duplicateKeys",
  "possibleDuplicates",
  "incomplete",
  "unknownTypes",
  "syntaxProblems",
  "unused",
];

const SHOW = {
  check_bibliography(answer, t) {
    const sections = BIBLIOGRAPHY.filter(
      (name) => list(answer[name]).length > 0,
    ).map((name) => ({
      title: t(`bib-${name}`),
      count: answer[`${name}Total`] ?? answer[name].length,
      items: answer[name].map(itemOf),
    }));
    const { entries, citedKeys } = answer.counts ?? {};
    return {
      good: sections.length === 0,
      headline: sections.length === 0 ? t("bib-good") : t("bib-found"),
      facts: [
        [t("bib-entries"), entries],
        [t("bib-cited"), citedKeys],
      ],
      sections,
      notes: list(answer.note),
      next: list(answer.incomplete).some((one) => one.doi)
        ? "complete_references"
        : null,
    };
  },

  lint_latex(answer, t) {
    const sections = list(answer).map((rule) => ({
      title: String(rule.problem),
      count: rule.count ?? list(rule.places).length,
      weight: String(rule.severity),
      items: list(rule.places).map(itemOf),
    }));
    const order = ["error", "warning", "style"];
    sections.sort((a, b) => order.indexOf(a.weight) - order.indexOf(b.weight));
    return {
      good: sections.length === 0,
      headline: sections.length === 0 ? t("lint-good") : t("lint-found"),
      sections,
    };
  },

  word_count(answer, t) {
    return {
      headline: t("words-headline", { count: answer.words }),
      facts: [
        "wordsInText",
        "wordsInHeadings",
        "wordsOutsideText",
        "headings",
        "floats",
      ].map((name) => [t(`words-${name}`), answer[name]]),
    };
  },

  check_submission(answer, t) {
    const sections = ["problems", "warnings"]
      .filter((name) => list(answer[name]).length > 0)
      .map((name) => ({
        title: t(`submission-${name}`),
        count: answer[name].length,
        weight: name === "problems" ? "error" : "warning",
        open: true,
        items: answer[name].map(itemOf),
      }));
    return {
      good: sections.length === 0,
      headline:
        sections.length === 0 ? t("submission-good") : t("submission-found"),
      facts: [
        [t("submission-venue"), answer.venue?.name],
        [t("words-words"), answer.words],
        [t("submission-abstract"), answer.abstractWords],
      ],
      sections,
      notes: answer.venue?.checked
        ? [t("submission-checked", { date: answer.venue.checked })]
        : [],
    };
  },

  list_comments(answer, t) {
    return {
      headline: t("comments-headline", { count: list(answer).length }),
      sections: [
        {
          open: true,
          items: list(answer).map((comment) => ({
            text: list(comment.messages)
              .map(({ author, content }) => `${author}: ${content}`)
              .join("\n"),
            detail: `“${comment.text}”`,
            places: [
              { path: String(comment.file), line: Number(comment.line) },
            ],
          })),
        },
      ],
    };
  },

  search_zotero(answer, t) {
    return {
      headline: t("zotero-found"),
      sections: list(answer).map(({ library, total, items }) => ({
        title: String(library),
        count: total,
        open: true,
        items: list(items).map((work) => workOf(work, library)),
      })),
    };
  },

  compare_with_zotero(answer, t) {
    const missing = list(answer.missingFromProject);
    const undefinedKeys = list(answer.citedWithoutEntry);
    const { library } = answer.zotero ?? {};
    return {
      good: missing.length === 0 && undefinedKeys.length === 0,
      headline: t(missing.length === 0 ? "zotero-complete" : "zotero-missing"),
      facts: [
        [t("zotero-looked"), answer.zotero?.looked_at],
        [t("zotero-in-project"), answer.counts?.inProject],
      ],
      sections: [
        {
          title: t("zotero-not-in-project"),
          count: answer.counts?.missingFromProject ?? missing.length,
          open: true,
          items: missing.map((work) => workOf(work, library)),
        },
        {
          title: t("bib-undefinedCitations"),
          count: undefinedKeys.length,
          items: undefinedKeys.map(itemOf),
        },
      ].filter(({ items }) => items.length > 0),
      notes: list(answer.zotero?.note),
    };
  },

  create_diff_pdf(answer, t) {
    const { added = 0, deleted = 0 } = answer.changes ?? {};
    return {
      good: Boolean(answer.pdf),
      headline: t(answer.pdf ? "diff-done" : "diff-failed"),
      facts: [
        [t("diff-added"), added],
        [t("diff-deleted"), deleted],
      ],
      file: answer.pdf && { url: String(answer.pdf), name: "changes.pdf" },
      notes: list(answer.note ?? answer.error).map(String),
    };
  },

  export_docx(answer, t) {
    const warnings = list(answer.warnings);
    return {
      good: Boolean(answer.link),
      headline: t("word-done"),
      file: answer.link && { url: String(answer.link), name: "paper.docx" },
      sections:
        warnings.length === 0
          ? []
          : [
              {
                title: t("word-warnings"),
                count: warnings.length,
                items: warnings.map(itemOf),
              },
            ],
    };
  },
};

const changed = (answer, t) => ({
  good: true,
  headline: t("changed"),
  sections: [
    {
      open: true,
      items: list(answer.results ?? answer.added ?? answer).map(itemOf),
    },
  ],
  notes: [...list(answer.hint), ...list(answer.more)].map(String),
});
for (const name of [
  "complete_references",
  "add_reference",
  "import_from_zotero",
]) {
  SHOW[name] = changed;
}

/**
 * @param {string} name of the tool
 * @param {string} text its answer
 * @param {(key: string, values?: object) => string} t
 */
function present(name, text, t) {
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    answer = null;
  }
  const plain = { headline: text, facts: [], sections: [], notes: [] };
  if (answer === null || typeof answer !== "object") return plain;
  const shown = SHOW[name]?.(answer, t);
  if (!shown) return plain;
  return {
    ...plain,
    ...shown,
    facts: (shown.facts ?? []).filter(([, value]) => value !== undefined),
  };
}

module.exports = { present, placeOf };
