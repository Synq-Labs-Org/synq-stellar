/**
 * Words with the names members wrote themselves kept apart from them. A name may hold characters that turn the writing
 * direction, which would rearrange the sentence around it: each one is drawn inside its own `<bdi>`.
 */
import { createContext, useContext, type ReactNode } from "react";

/** The names of the people in the open group, for every sentence on its pages. */
export const MemberNames = createContext<readonly string[]>([]);

export function Isolated({ children, names = [] }: { children: string; names?: readonly string[] }) {
  const known = [...new Set([...useContext(MemberNames), ...names])].filter((n) => n !== "").sort((a, b) => b.length - a.length);
  if (!known.some((n) => children.includes(n))) return <>{children}</>;
  const found = new RegExp(`(${known.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`);
  // With the group kept in the pattern, every second part is a name.
  return <>{children.split(found).map((part, i): ReactNode => (i % 2 ? <bdi key={i}>{part}</bdi> : part))}</>;
}
