/** The private wallet of the signed-in member, for the pages that show a way into it. Null: nothing of it is shown. */
import { createContext, useContext } from "react";
import type { Private } from "../../lib/private/hooks.ts";

export const PrivateContext = createContext<Private | null>(null);

/** The wallet, only once this server is known to have private payments. */
export function usePresent(): Private | null {
  const found = useContext(PrivateContext);
  if (!found || found.absent) return null;
  return found.client === null && found.snapshot.status === "LOADING" ? null : found;
}
