"use strict";
/* Texts of everything that has to do with an Overleaf server, by language. */
const pages = require("./strings.json");
const dialogs = require("./dialogs.json");
const tools = require("../tools/strings.json");

const LANGUAGES = ["en", "de"];

/** Overleaf has more interface languages; the rest gets English here. */
function languageFor(code) {
  const short = String(code || "").slice(0, 2);
  return LANGUAGES.includes(short) ? short : "en";
}

function text(language, key, values = {}) {
  const found =
    dialogs[language]?.[key] ??
    pages[language]?.[key] ??
    tools[language]?.[key];
  if (found === undefined) return key;
  return found.replace(/\{(\w+)\}/g, (all, name) =>
    String(values[name] ?? all),
  );
}

module.exports = { languageFor, text };
