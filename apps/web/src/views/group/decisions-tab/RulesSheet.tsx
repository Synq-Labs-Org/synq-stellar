/** Every term, word for word, from the signed bytes; and beside them what no one signs. */
import { useState, type ReactNode } from "react";
import { Sheet } from "../../../ui/Sheet.tsx";

export function RulesSheet({ label = "Read every rule", children }: { label?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="decide-link" onClick={() => setOpen(true)}>{label}</button>
      {open && <Sheet title="Every rule" onClose={() => setOpen(false)}><div className="every-rule">{children}</div></Sheet>}
    </>
  );
}
