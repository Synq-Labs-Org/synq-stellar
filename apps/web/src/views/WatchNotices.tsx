/** Notices about Sync itself from healthz, shown as plain system lines with no new look. */
import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Notice } from "../ui/components.tsx";

// The other notices are as old as the last finished check, so none of them is repeated beside this one.
const STALE_LINE = "Sync has not been able to look for problems lately. Warnings about group money may be late. Anyone can still leave with their share.";

export function WatchNotices() {
  // Shares the cached "health" request with the rest of the app. Unreadable health says nothing rather than claiming all is well.
  const health = useResource("health", (signal) => api("healthz", { signal }), 30_000);
  const watch = health.data?.watch;
  if (!watch || watch.state === "OFF") return null;
  const lines = watch.state === "STALE" ? [STALE_LINE] : watch.notices.map((notice) => notice.words);
  if (lines.length === 0) return null;
  return (
    <Notice tone="warn">
      {lines.map((line, i) => <div key={`${i}:${line}`}>{line}</div>)}
    </Notice>
  );
}
