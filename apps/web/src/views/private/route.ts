/** Where the Private page is: the app's address holds it, so a reload and Back keep their place. */
export type Move =
  | { move: "home" | "turn-on" | "restore" | "words" | "forget" | "history" | "take-out" }
  | { move: "put-in"; atoms: string | null }
  | { move: "pay"; personId: string | null }
  | { move: "received"; entry: string }
  | { move: "group"; groupId: string; part: "home" | "add" | "out" }
  | { move: "groups" | "swap" | "way-out" }
  | { move: "lend"; back: boolean };

export const PRIVATE = "#/wallet/private";
export const to = (...parts: string[]): string => [PRIVATE, ...parts].join("/");

export function parseMove(at: string | null): Move {
  const [move, arg] = (at ?? "").split("/");
  if (move === "turn-on" || move === "restore" || move === "words" || move === "forget" || move === "history" || move === "take-out") return { move };
  if (move === "put-in") return { move, atoms: /^[1-9][0-9]{0,19}$/.test(arg ?? "") ? arg! : null };
  if (move === "pay") return { move, personId: /^[0-9a-f-]{36}$/.test(arg ?? "") ? arg! : null };
  if (move === "groups" || move === "swap" || move === "way-out") return { move };
  if (move === "lend") return { move, back: arg === "back" };
  const [, , part] = (at ?? "").split("/");
  if (move === "group" && /^[0-9a-f-]{36}$/.test(arg ?? "")) return { move, groupId: arg!, part: part === "add" || part === "out" ? part : "home" };
  if (move === "received" && /^[0-9]{1,10}$/.test(arg ?? "")) return { move, entry: `note:${arg}` };
  return { move: "home" };
}

export const go = (hash: string): void => { location.hash = hash; };
