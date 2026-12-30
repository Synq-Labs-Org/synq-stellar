/** Reduced motion, on or off, whatever the computer says: the app's own media rules are switched, not imitated. */
export type Motion = "system" | "on" | "off";

const written = new WeakMap<CSSMediaRule, string>();
const QUERY = /\(prefers-reduced-motion(\s*:\s*(reduce|no-preference))?\)/;

function rules(list: CSSRuleList, visit: (rule: CSSMediaRule) => void): void {
  for (const rule of list) {
    if (rule instanceof CSSMediaRule) visit(rule);
    if (rule instanceof CSSGroupingRule) rules(rule.cssRules, visit);
  }
}

export function applyMotion(motion: Motion): () => void {
  const visit = (rule: CSSMediaRule): void => {
    const original = written.get(rule) ?? rule.media.mediaText;
    if (!QUERY.test(original)) return;
    written.set(rule, original);
    if (motion === "system") { rule.media.mediaText = original; return; }
    const holds = original.includes("no-preference") ? motion === "off" : motion === "on";
    rule.media.mediaText = original.replace(QUERY, holds ? "(min-width: 0px)" : "(max-width: 0px)");
  };
  for (const sheet of document.styleSheets) rules(sheet.cssRules, visit);
  if (motion === "system") return () => {};
  const real = window.matchMedia;
  window.matchMedia = (query: string) => real.call(window, query.replace(QUERY, (found) =>
    (found.includes("no-preference") ? motion === "off" : motion === "on") ? "(min-width: 0px)" : "(max-width: 0px)"));
  return () => { window.matchMedia = real; applyMotion("system"); };
}
