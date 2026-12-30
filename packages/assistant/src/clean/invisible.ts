/** Characters nobody can see, and marks that turn text around. */
const UNSEEN = /[\p{Cc}\p{Cs}\p{Co}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
/** Joiners and emoji selectors stay where a script or an emoji needs them, which is never beside plain Latin text. */
const JOINERS = new Set(["\u200c", "\u200d"]);
const SELECTORS = new Set(["\ufe0e", "\ufe0f"]);
const beyondAscii = (c: string | undefined): boolean => c !== undefined && c.charCodeAt(0) > 127;

/** The text as a person sees it. Line breaks and tabs stay. A pile of marks on one letter is cut to four. */
export function stripUnseen(text: string): string {
  return text
    .replace(UNSEEN, (c: string, at: number, all: string) => {
      if (c === "\n" || c === "\t") return c;
      if (c === "\u2028" || c === "\u2029") return "\n";
      if (JOINERS.has(c)) return beyondAscii(all[at - 1]) && beyondAscii(all[at + 1]) ? c : "";
      if (SELECTORS.has(c)) return beyondAscii(all[at - 1]) ? c : "";
      return "";
    })
    .replace(/(\p{M}{4})\p{M}+/gu, "$1");
}
