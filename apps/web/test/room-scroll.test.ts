/**
 * LOCAL_UNIT. A group's page must not be scrollable as a whole: its messages scroll, nothing around them. A box with
 * `overflow: hidden` can still be scrolled by focus or `scrollIntoView`; only `clip` cannot. jsdom lays nothing out,
 * so this reads the rules; the walk in evidence/whole-app measured it in a browser.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/styles/orbit.css", import.meta.url), "utf8");

describe("the boxes around a group's messages", () => {
  it.each([
    '.shell[data-group] main:has(> .group-frame:not([data-view="section"])) {', '.group-frame:not([data-view="section"]) {', "\n.room {",
  ])("cannot be scrolled: %s", (rule) => {
    const from = css.indexOf(rule);
    expect(from).toBeGreaterThanOrEqual(0);
    expect(css.slice(from, css.indexOf("}", from))).toContain("overflow: clip;");
  });
});
