/** Sync's mark: a small pearl, never a letter face. A picture of our own, always beside the written name. */
import pearl from "./pearl.webp";
import "../../styles/assistant.css";

export function Pearl({ size = 30, working = false, dim = false }: { size?: number; working?: boolean; dim?: boolean }) {
  return <img className={["sync-pearl", working && "is-working", dim && "is-dim"].filter(Boolean).join(" ")} src={pearl} alt="" width={size} height={size} draggable={false} />;
}

/** "Only you": the mark of everything that nobody else sees. */
export function Lock({ size = 14 }: { size?: number }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d="M3.5 7h9v7h-9zM5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
