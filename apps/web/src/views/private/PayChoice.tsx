/** Where a contact is already being paid from the account: one press to pay them from private money instead. */
import { usePresent } from "./context.ts";
import { to } from "./route.ts";
import "./private.css";

export function PayChoice({ userId }: { userId: string }) {
  if (!usePresent()) return null;
  return (
    <nav className="pv-lens pv-choice" aria-label="From your account, how">
      <a href={`#/wallet/send/${userId}`} aria-current="page">Public</a>
      <a href={to("pay", userId)}>Private</a>
    </nav>
  );
}
