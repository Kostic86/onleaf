"use strict";
/* The tab with the tools of the Overleaf server. */
/* global ai, element, $ */
const MAX_SHOWN = 8;
let latest = 0; // an answer to an older click is no longer wanted

/** What has been shown last; without it the list of tools comes up. */
async function showTools() {
  const { texts } = window.panelState;
  const turn = ++latest;
  const main = $("tools");
  main.replaceChildren(element("p", texts.busy, "soft"));
  const { groups, none } = await ai.tools();
  if (turn !== latest) return;
  if (none) {
    const again = element("button", texts.again, "wide");
    again.onclick = () => void showTools();
    main.replaceChildren(element("p", none), again);
    return;
  }
  main.replaceChildren(
    ...groups.map(({ title, tools }) => {
      const group = element("section", "", "group");
      group.append(
        element("h2", title),
        ...tools.map((tool) => {
          const button = element("button", "", "tool");
          button.append(
            element("strong", tool.title),
            element("span", tool.about, "soft"),
          );
          button.onclick = () => void openTool(tool);
          return button;
        }),
      );
      return group;
    }),
  );
  main.scrollTop = 0;
}

function page(tool) {
  const back = element("button", `‹ ${window.panelState.texts.back}`, "back");
  back.onclick = () => void showTools();
  const body = element("div", "");
  body.setAttribute("role", "status");
  $("tools").replaceChildren(back, element("h1", tool.title), body);
  $("tools").scrollTop = 0;
  return body;
}

async function openTool(tool) {
  const body = page(tool);
  if (!tool.ask) return run(tool, "", body);
  const { texts } = window.panelState;
  if (tool.ask.file) {
    const answer = element("div", "");
    const choose = element("button", texts["choose-file"], "primary");
    choose.onclick = async () => {
      const turn = ++latest;
      choose.disabled = true;
      answer.replaceChildren(element("p", texts.busy, "soft"));
      const result = await ai.importWord();
      choose.disabled = false;
      if (turn !== latest) return;
      answer.replaceChildren(
        ...(result === null
          ? []
          : result.failed
            ? [element("p", result.failed, "bad")]
            : partsOf(result)),
      );
    };
    body.replaceChildren(element("p", tool.about, "soft"), choose, answer);
    choose.focus();
    return;
  }
  const form = element("form", "");
  const label = element("label", tool.ask.label);
  let field;
  if (tool.ask.input) {
    field = element("input", "");
    field.type = "text";
    field.required = true;
  } else {
    const turn = ++latest;
    body.replaceChildren(element("p", texts.busy, "soft"));
    const choices = await ai.choices(tool.ask.select);
    if (turn !== latest) return;
    if (choices.failed || choices.length === 0) {
      body.replaceChildren(element("p", choices.failed ?? texts.nothing));
      return;
    }
    field = element("select", "");
    for (const { value, label: text } of choices) {
      field.append(Object.assign(element("option", text), { value }));
    }
  }
  const answer = element("div", "");
  label.append(field);
  form.append(label, element("button", texts.run, "primary"));
  form.onsubmit = (event) => {
    event.preventDefault();
    void run(tool, field.value, answer);
  };
  body.replaceChildren(element("p", tool.about, "soft"), form, answer);
  field.focus();
}

async function run(tool, value, body) {
  const { texts } = window.panelState;
  const turn = ++latest;
  body.replaceChildren(element("p", texts.busy, "soft"));
  const result = await ai.runTool(tool.name, value);
  if (turn !== latest) return;
  body.replaceChildren(...show(result, tool, value, body));
}

/** What came out, without what can be done next. */
function partsOf(result) {
  const parts = [
    element("p", result.headline, result.good ? "headline good" : "headline"),
  ];
  if (result.facts.length > 0) {
    const facts = element("dl", "");
    for (const [name, fact] of result.facts) {
      facts.append(element("dt", name), element("dd", String(fact)));
    }
    parts.push(facts);
  }
  if (result.file) parts.push(saveButton(result.file));
  for (const section of result.sections) parts.push(sectionOf(section));
  for (const note of result.notes) parts.push(element("p", note, "soft"));
  return parts;
}

function show(result, tool, value, body) {
  const { texts } = window.panelState;
  const again = element("button", texts.again, "wide");
  again.onclick = () => void run(tool, value, body);
  if (result.failed) return [element("p", result.failed, "bad"), again];
  const parts = partsOf(result);
  if (result.next) {
    const next = element("button", texts.next, "primary");
    next.onclick = () =>
      void openTool({ name: result.next, title: texts.next });
    parts.push(next);
  }
  const items = result.sections.flatMap(({ title, items: all }) =>
    all.map(({ text, detail, places }) =>
      [
        title,
        text,
        detail,
        places.map(({ path, line }) => `${path}:${line}`).join(", "),
      ]
        .filter(Boolean)
        .join(" | "),
    ),
  );
  const fixable = ["check_bibliography", "lint_latex", "check_submission"];
  if (
    fixable.includes(tool.name) &&
    items.length > 0 &&
    window.panelState.tools.some(({ chat }) => chat)
  ) {
    const fix = element("button", texts.fix, "wide");
    fix.onclick = () =>
      void window.askAi(
        `${texts["fix-text"].replace("{tool}", tool.title)}\n\n${items.slice(0, 40).join("\n")}`,
      );
    parts.push(fix);
  }
  parts.push(again);
  return parts;
}

function saveButton(file) {
  const { texts } = window.panelState;
  const button = element("button", texts.save, "primary");
  button.onclick = async () => {
    button.disabled = true;
    const { saved, failed } = await ai.save(file);
    button.disabled = false;
    button.textContent = failed ?? texts.saved.replace("{name}", saved);
  };
  return button;
}

function sectionOf({ title, count, weight, open, items }) {
  const details = element("details", "", `found ${weight ?? ""}`);
  details.open = open || weight === "error" || items.length <= 3;
  if (title) {
    const summary = element("summary", title);
    if (count !== undefined) {
      summary.append(element("span", String(count), "count"));
    }
    details.append(summary);
  } else details.open = true;
  const list = element("ul", "");
  details.append(list);
  const fill = (from, to) => list.append(...items.slice(from, to).map(rowOf));
  fill(0, MAX_SHOWN);
  if (items.length > MAX_SHOWN) {
    const rest = String(items.length - MAX_SHOWN);
    const more = element(
      "button",
      window.panelState.texts.more.replace("{count}", rest),
      "wide",
    );
    more.onclick = () => {
      more.remove();
      fill(MAX_SHOWN);
    };
    details.append(more);
  }
  return details;
}

function rowOf({ text, detail, places, add, note }) {
  const { texts } = window.panelState;
  const row = element("li", "");
  if (text) row.append(element("div", text, "text"));
  if (detail) row.append(element("div", detail, "soft"));
  for (const place of places) {
    const link = element("button", `${place.path}:${place.line}`, "place");
    link.onclick = async () => {
      if (await ai.jump(place.path, place.line)) return;
      link.textContent = texts["jump-failed"].replace("{path}", place.path);
    };
    row.append(link);
    if (place.text && place.text !== text) {
      row.append(element("div", place.text, "soft"));
    }
  }
  if (note) row.append(element("div", `${texts.added}: ${note}`, "soft"));
  if (add) {
    const button = element("button", texts.add, "add");
    button.onclick = async () => {
      button.disabled = true;
      const { failed } = await ai.addWork(add);
      button.textContent = failed ?? texts.added;
      button.disabled = !failed;
    };
    row.append(button);
  }
  return row;
}
