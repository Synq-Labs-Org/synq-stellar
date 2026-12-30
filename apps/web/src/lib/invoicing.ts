/**
 * Whether this server has invoicing, which decides the Business link. The server takes a few seconds to say, so its
 * last answer is kept in this browser and used until then: null is "not known yet".
 */
import { useEffect } from "react";
import type { Capabilities } from "@sync-stellar/schemas";

const KEY = "sync.invoicing";
const kept = (): boolean | null => {
  try {
    const value = localStorage.getItem(KEY);
    return value === null ? null : value === "yes";
  } catch { return null; }
};

export function useInvoicing(answer: Capabilities | null): boolean | null {
  const said = answer ? answer.capabilities.some((c) => c.capability === "invoices" && c.status === "ENABLED") : null;
  useEffect(() => {
    if (said === null) return;
    try { localStorage.setItem(KEY, said ? "yes" : "no"); } catch { /* this visit only */ }
  }, [said]);
  return said ?? kept();
}
