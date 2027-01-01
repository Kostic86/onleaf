"use strict";
/* What a sync says to the user. `t(key, values)` gives the text. */

function list(t, paths) {
  const shown = paths.slice(0, 12).map((path) => `• ${path}`);
  if (paths.length > 12) {
    shown.push(t("and-more", { count: paths.length - 12 }));
  }
  return shown.join("\n");
}

/**
 * Both versions of the places in question. The choice replaces them as a
 * whole, so what does not fit in here is mentioned.
 */
function describePlaces(t, places) {
  const LENGTH = 900;
  const COUNT = 2;
  let complete = places.length <= COUNT;
  const cut = (text) => {
    if (text.length <= LENGTH) return text || t("deleted");
    complete = false;
    return `${text.slice(0, LENGTH)} …`;
  };
  const shown = places
    .slice(0, COUNT)
    .map(
      ({ mine, theirs }) =>
        `${t("online")}:\n${cut(theirs)}\n\n${t("yours")}:\n${cut(mine)}`,
    );
  const count =
    places.length === 1
      ? t("conflict-place")
      : t("conflict-places", { count: places.length });
  if (!complete) shown.push(t("conflict-cut", { markers: t("take-both") }));
  return [count, ...shown, t("conflict-scope")].join("\n\n");
}

function describeError(t, error, host) {
  if (error.kind === "auth") {
    return { message: t("kind-auth"), detail: t("kind-auth-detail") };
  }
  if (error.kind === "offline") {
    return {
      message: t("kind-offline", { host }),
      detail: t("kind-offline-detail"),
    };
  }
  return {
    message: t("sync-stopped"),
    detail: `${error.message}\n\n${t("sync-stopped-detail")}`,
  };
}

/** One line for the start page. */
function errorLine(t, error, host) {
  // Only codes of desktop/main/live have a text; Node.js has codes as well.
  const known = error.code && t(error.code, { host });
  if (known && known !== error.code) return known;
  if (error.kind === "auth" || error.kind === "offline") {
    const { message, detail } = describeError(t, error, host);
    return `${message}. ${detail}`;
  }
  return error.message;
}

function describeResult(t, result) {
  const parts = [];
  const section = (key, paths) => {
    if (paths.length > 0) parts.push(`${t(key)}\n${list(t, paths)}`);
  };
  section("pulled", result.pulled);
  section("pushed", result.pushed);
  section("merged", result.merged);
  section("deleted-local", result.deletedLocal);
  section("deleted-remote", result.deletedRemote);
  section("left-open", result.open);
  section(
    "errors",
    result.errors.map(({ path, message }) => `${path}: ${message}`),
  );
  section(
    "skipped",
    result.skipped.map(({ path, reason }) => `${path}: ${reason}`),
  );
  if (result.unfinished) parts.push(t("unfinished"));
  const attention = result.open.length > 0; // waits for an answer
  const retry = result.errors.length > 0 || result.unfinished;
  const notes = result.skipped.some(({ hidden }) => !hidden);
  const done = parts.length > 0 ? t("done") : t("all-equal");
  return {
    attention,
    retry,
    notes,
    message: attention || retry ? t("incomplete") : done,
    detail: parts.join("\n\n"),
  };
}

module.exports = {
  list,
  describePlaces,
  describeError,
  errorLine,
  describeResult,
};
