/** On every page while the week runs, so that nobody's account closes unseen. Read again as the person moves about. */
import { api } from "../../lib/api.ts";
import { useResource } from "../../lib/hooks.ts";
import * as say from "./words.ts";
import "./closing.css";

export function ClosingBanner({ at }: { at: string }) {
  const status = useResource("closing-banner", (signal) => api("closingStatus", { signal }), 60_000, at);
  const closure = status.data?.closure;
  // Not known is said on the security page; here nothing is claimed either way.
  if (!closure) return null;
  return (
    <p className="closing-banner" role="status">
      <span>{say.closesOn(closure.closesAt)}. {say.WAITING}</span>
      <a href="#/security">Keep my account</a>
    </p>
  );
}
