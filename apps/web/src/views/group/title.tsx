/** A section's own title under the group's header, which holds the page's only first heading. */
import type { ReactNode } from "react";

export function SectionTitle({ title, lead }: { title: ReactNode; lead?: ReactNode }) {
  return (
    <header className="page-head">
      <div className="page-title">
        <h2>{title}</h2>
        {lead && <p>{lead}</p>}
      </div>
    </header>
  );
}
