"use strict";
/* The chat with an AI tool. Everything it says is shown as text, never run. */
/* global ai, element, $ */

const chat = { busy: false, parts: new Map(), selection: null, without: false };

const textOf = (name) => window.panelState.texts[name];

/** Bold, emphasis and code of one line, as elements. */
function inline(text) {
  const parts = [];
  const pattern =
    /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|\[([^\]]+)\]\([^)]*\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(last, match.index));
    const [all, code, bold, emphasis, link] = match;
    if (code) parts.push(element("code", code));
    else if (bold) parts.push(element("strong", bold));
    else if (emphasis) parts.push(element("em", emphasis));
    else parts.push(link);
    last = match.index + all.length;
  }
  parts.push(text.slice(last));
  return parts;
}

/** The little Markdown that answers have. */
function rich(text) {
  const blocks = [];
  let list = null;
  let code = null;
  let paragraph = null;
  const close = () => (list = paragraph = null);
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) {
      if (code) code = null;
      else blocks.push((code = element("pre", "")));
      close();
      continue;
    }
    if (code) {
      code.textContent += `${line}\n`;
      continue;
    }
    const item = /^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/.exec(line);
    const heading = /^#+\s+(.*)$/.exec(line);
    if (item) {
      const kind = item[1] ? "ol" : "ul";
      if (list?.localName !== kind) {
        list = element(kind, "");
        if (item[1]) list.start = Number(item[1]);
        blocks.push(list);
      }
      const entry = element("li", "");
      entry.append(...inline(item[2]));
      list.append(entry);
      paragraph = null;
    } else if (line.trim() === "") close();
    else if (heading) {
      const title = element("p", "");
      title.append(element("strong", heading[1]));
      blocks.push(title);
      close();
    } else {
      if (paragraph) paragraph.append(" ");
      else {
        blocks.push((paragraph = element("p", "")));
        list = null;
      }
      paragraph.append(...inline(line));
    }
  }
  return blocks;
}

/** Add something at the end; stay there if the reader was there. */
function add(node) {
  const log = $("log");
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  if (node.parentNode !== log) log.insertBefore(node, $("working"));
  if (atEnd) log.scrollTop = log.scrollHeight;
  return node;
}

function setBusy(busy) {
  chat.busy = busy;
  $("working").hidden = !busy;
  $("send").textContent = textOf(busy ? "stop" : "send");
  if (busy) $("log").scrollTop = $("log").scrollHeight;
}

const ON = {
  text({ id, delta }) {
    let part = chat.parts.get(id);
    if (!part) {
      part = { text: "", node: add(element("div", "", "says")) };
      chat.parts.set(id, part);
    }
    part.text += delta;
    part.node.replaceChildren(...rich(part.text));
    add(part.node);
  },

  step({ id, kind, name, state }) {
    let node = chat.parts.get(id);
    if (!node) {
      node = add(element("div", "", "step"));
      chat.parts.set(id, node);
    }
    const short = name.length > 60 ? `${name.slice(0, 60)}…` : name;
    const said = kind === "tool" ? short.replaceAll("_", " ") : short;
    node.textContent = `${textOf(`step-${kind}`)} ${said}`;
    node.title = name;
    node.classList.toggle("failed", state === "failed");
  },

  change({ id, path, pieces, canUndo }) {
    const card = element("section", "", "card");
    const head = element("header", "");
    head.append(element("strong", path), element("span", textOf("changed")));
    card.append(head);
    for (const lines of pieces) {
      const block = element("div", "", "diff");
      for (const line of lines) {
        const kind = { "+": "plus", "-": "minus" }[line[0]] ?? "same";
        block.append(element("div", line.slice(1) || " ", kind));
      }
      card.append(block);
    }
    const first = pieces[0]?.find(
      (line) => line.startsWith("+") && line.length > 1,
    );
    const actions = element("footer", "");
    if (first) {
      const show = element("button", textOf("show-place"));
      show.onclick = () => void ai.show(path, first.slice(1));
      actions.append(show);
    }
    if (canUndo) {
      const undo = element("button", textOf("undo"));
      undo.onclick = async () => {
        undo.disabled = true;
        const done = await ai.undo(id);
        card.classList.toggle("undone", done);
        undo.replaceWith(
          element("span", textOf(done ? "undone" : "undo-failed"), "soft"),
        );
      };
      actions.append(undo);
    }
    card.append(actions);
    add(card);
  },

  ask({ id, kind, name, detail, reason }) {
    const card = element("section", "", "card question");
    card.append(element("strong", textOf(`ask-${name ?? kind}`)));
    if (reason) card.append(element("p", reason));
    if (detail) card.append(element("pre", detail));
    card.append(element("p", textOf("ask-note"), "soft"));
    const actions = element("footer", "");
    for (const allowed of [false, true]) {
      const button = element("button", textOf(allowed ? "allow" : "deny"));
      button.onclick = () => {
        ai.answer(id, allowed);
        actions.replaceChildren(
          element("span", textOf(allowed ? "allowed" : "denied"), "soft"),
        );
        card.classList.remove("question");
      };
      actions.append(button);
    }
    const all = element("button", textOf("allow-all"));
    all.title = textOf("all-allowed");
    all.onclick = () => allowAll(true);
    actions.append(all);
    card.append(actions);
    add(card);
    card.scrollIntoView({ block: "nearest" });
  },

  end({ error }) {
    setBusy(false);
    // What was still asked is answered by the end of the turn.
    closeQuestions("denied");
    if (error) add(element("p", error, "bad"));
  },

  gone({ error }) {
    ON.end({ error: error || textOf("gone") });
    const again = element("button", textOf("restart"), "wide");
    again.onclick = () => void openChat(chat.tool);
    add(again);
  },
};

function closeQuestions(answer) {
  for (const open of document.querySelectorAll(".question footer")) {
    open.replaceChildren(element("span", textOf(answer), "soft"));
    open.parentNode.classList.remove("question");
  }
}

/** For this chat only; the line above the text says so all the time. */
function allowAll(on) {
  ai.allowAll(on);
  if (on) closeQuestions("allowed");
  $("all-allowed").hidden = !on;
  $("message").focus();
}

ai.onChat((event) => ON[event.type]?.(event));

function send() {
  const text = $("message").value.trim();
  if (text === "" || chat.busy) return;
  const selection = chat.without ? null : chat.selection;
  const mine = element("div", text, "mine");
  if (selection)
    mine.prepend(element("div", selectionLabel(selection), "about"));
  $("composer").prepend($("tasks")); // from now on at hand above the text
  add(mine);
  void chat.started.then((error) => error || ai.send(text, selection));
  $("message").value = "";
  setBusy(true);
}

const selectionLabel = ({ path, line }) =>
  textOf("selected").replace("{path}", path).replace("{line}", line);

/** The selection is looked at whenever the chat gets the focus. */
async function lookAtSelection() {
  if ($("chat").hidden) return;
  const selection = await ai.selection();
  if (selection?.text !== chat.selection?.text) chat.without = false;
  chat.selection = selection;
  const shown = selection !== null && !chat.without;
  $("selection").hidden = !shown;
  if (shown) $("selection-label").textContent = selectionLabel(selection);
}

/** Returns false if the tool could not be started. */
async function openChat(tool) {
  const { texts, tasks, suggest } = window.panelState;
  Object.assign(chat, { tool, parts: new Map(), selection: null });
  for (const node of [...$("log").children]) {
    if (node !== $("working") && node !== $("tasks")) node.remove();
  }
  $("working").textContent = texts.thinking;
  $("message").placeholder = `${tool.name}: ${texts.write}`;
  $("message").setAttribute("aria-label", texts.write);
  $("suggest-label").textContent = texts.suggest;
  $("suggest-row").title = texts["suggest-hint"];
  $("suggest").checked = suggest;
  $("selection-drop").title = texts.without;
  $("selection-drop").setAttribute("aria-label", texts.without);
  $("log").prepend($("tasks"));
  $("all-allowed").hidden = true;
  $("all-allowed-label").textContent = texts["all-allowed"];
  $("ask-again").textContent = texts["ask-again"];
  $("tasks").replaceChildren(
    element("p", texts.start),
    ...tasks.map(({ title, text }) => {
      const button = element("button", title, "task");
      button.onclick = () => prefill(text);
      return button;
    }),
  );
  setBusy(false);
  $("message").focus(); // writing may begin before the tool is there
  chat.started = ai.startChat(tool.id);
  const error = await chat.started;
  if (error) {
    add(element("p", `${texts.failed} ${error}`, "bad"));
    return false;
  }
  void lookAtSelection();
  return true;
}

function prefill(text) {
  // What somebody has begun to write is kept, another task is replaced.
  let own = $("message").value.trim();
  for (const task of window.panelState.tasks) {
    if (own.startsWith(task.text.trim())) {
      own = own.slice(task.text.trim().length).trim();
      break;
    }
  }
  $("message").value = own ? `${text}\n${own}` : text;
  $("message").focus();
}

$("send").onclick = () => (chat.busy ? ai.interrupt() : send());
$("message").onkeydown = (event) => {
  // Also the Enter that ends a composed character (Japanese, accents).
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  send();
};
$("suggest").onchange = () => {
  window.panelState.suggest = $("suggest").checked;
  ai.suggest($("suggest").checked);
};
$("ask-again").onclick = () => allowAll(false);
$("selection-drop").onclick = () => {
  chat.without = true;
  $("selection").hidden = true;
  $("message").focus();
};
window.addEventListener("focus", () => void lookAtSelection());
