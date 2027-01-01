"use strict";
/* For all scripts of the panel; loaded first. */
/* exported $, element */
const $ = (id) => document.getElementById(id);

function element(name, text, className = "") {
  return Object.assign(document.createElement(name), {
    textContent: text,
    className,
  });
}
