import type { ReactNode } from "react";
import type { VaultView } from "@sync-stellar/schemas";
import { dateTime } from "../../lib/network.ts";
import { Notice, TxLink } from "../components.tsx";
import type { Origin, Resource } from "./types.ts";

export const words = (code: string): string => code.charAt(0) + code.slice(1).toLowerCase().replaceAll("_", " ");

export const DeveloperLiquidity = () => <span className="tag warn">Developer-controlled liquidity</span>;
export const Estimate = () => <span className="tag">Estimate</span>;

type EvidenceLevel = VaultView["evidence"];
const CLASS: Record<EvidenceLevel, string> = {
  LOCAL_UNIT: "Example data", LOCAL_UPSTREAM: "Local test data", TESTNET_READ: "Read from testnet", TESTNET_LIVE: "Testnet",
};
/** The server's class for a value, in words. */
export const DataClass = ({ evidence }: { evidence: EvidenceLevel }) =>
  <span className={evidence.startsWith("LOCAL") ? "tag warn" : "tag"}>{CLASS[evidence]}</span>;

/** A made-up hash must never link to an explorer. */
export function Hash({ hash, origin }: { hash: string; origin: Origin }) {
  return origin === "TESTNET" ? <TxLink hash={hash} /> : <span className="muted">Example transaction, not on any network</span>;
}

/** Loading, failure, absence and the origin of what is shown, the same way on every screen. */
export function Loaded<T>({ resource, what, onRetry, children }: {
  resource: Resource<T>;
  what: string;
  onRetry?: (() => void) | undefined;
  children: (data: T, origin: Origin) => ReactNode;
}) {
  if (resource.state === "loading") return <p className="pad muted" role="status">Loading {what.toLowerCase()}…</p>;
  if (resource.state === "unavailable") {
    return <Notice tone="warn"><strong>{what} is unavailable.</strong> {resource.reason} Nothing is shown in its place.</Notice>;
  }
  if (resource.state === "error") {
    return (
      <Notice tone="error">
        <p><strong>{what} could not be read.</strong> {resource.message}</p>
        {onRetry && <button type="button" onClick={onRetry}>Try again</button>}
      </Notice>
    );
  }
  return (
    <>
      {resource.origin === "FIXTURE"
        ? <Notice tone="warn"><strong>Example data.</strong> None of this was read from a network.</Notice>
        : resource.origin === "TESTNET" && <p className="pad muted">Testnet{resource.readAt === null ? ", read time unknown" : `, read ${dateTime(resource.readAt * 1000)}`}.</p>}
      {children(resource.data, resource.origin)}
    </>
  );
}
