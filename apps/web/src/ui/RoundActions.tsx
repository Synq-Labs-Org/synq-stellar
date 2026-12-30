/** A row of round actions, a circle with its word under it. The first one is the main act. */
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons.tsx";
import "../styles/round.css";

export function RoundActions({ children }: { children: ReactNode }) {
  return <div className="round-actions">{children}</div>;
}

export function RoundAction({ icon, label, first = false, href, onClick, disabled = false }: {
  icon: IconName; label: string; first?: boolean; href?: string; onClick?: () => void; disabled?: boolean;
}) {
  const classes = first ? "round first" : "round";
  const inside = <><span><Icon name={icon} size={22} /></span>{label}</>;
  return href !== undefined && !disabled
    ? <a className={classes} href={href}>{inside}</a>
    : <button type="button" className={classes} onClick={onClick} disabled={disabled}>{inside}</button>;
}
