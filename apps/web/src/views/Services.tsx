import { api } from "../lib/api.ts";
import { useResource } from "../lib/hooks.ts";
import { Columns, Facts, Failure, PageHeading, Section, StatusTag } from "../ui/components.tsx";

/** Plain names for what the server reports. One with no name here is shown as the server spells it. */
const CAPABILITY: Record<string, string> = { "funding.cctp": "Deposits from another chain", recurring_buys: "Recurring buys" };
const CHECK: Record<string, string> = { database: "Database", rpc: "Stellar testnet RPC", temporal: "Workflow service" };
const STATE: Record<string, string> = { UP: "Up", DOWN: "Down", NOT_CONFIGURED: "Not configured" };
const BACKGROUND: Record<string, string> = {
  withdrawals: "Paying withdrawals", groupWithdrawals: "Paying asset group withdrawals", otherChainPayments: "Payments from another chain",
  invoices: "Watching for invoice payments", tasks: "Deposits and follow-up tasks", agent: "Group agent", groupAgent: "Asset group agent",
};
const RUNS: Record<string, string> = { RUNNING: "Running", NOT_RUNNING: "Not running", UNKNOWN: "Could not be read" };
const FEES: Record<string, string> = {
  OK: "Has enough", LOW: "Running low", STOPPED: "Too low for ordinary actions", UNKNOWN: "Could not be read", NOT_CONFIGURED: "Not configured",
};

export function Services() {
  const capabilities = useResource("capabilities", (signal) => api("capabilities", { signal }));
  const health = useResource("health", (signal) => api("healthz", { signal }));
  const background = Object.entries(health.data?.services ?? {});
  const fees = health.data?.feeAccount;
  const allUp = health.data?.status === "OK" && background.every(([, state]) => state === "RUNNING") && fees !== "LOW" && fees !== "STOPPED";
  return (
    <>
      <PageHeading title="Services" lead="What this server can do right now." />
      <Columns
        main={
          <Section title="Services on this server" actions={<button type="button" onClick={capabilities.reload}>Reload</button>}>
            <Failure error={capabilities.error} what="Service list" />
            {capabilities.loading && !capabilities.data && <p className="pad muted" role="status">Reading the services…</p>}
            {capabilities.data?.capabilities.map((c) => {
              // Enabled says it was set up; `working`, where the server gives it, says it also worked lately.
              const [status, label] = c.status !== "ENABLED" ? ["failed", "Unavailable"] as const
                : c.working === false ? ["failed", "Not running"] as const : ["confirmed", "Available"] as const;
              return (
              <div className="row service" key={c.capability}>
                <span className="grow">
                  <strong>{CAPABILITY[c.capability] ?? c.capability}</strong>
                  <code className="muted">{c.capability}</code>
                </span>
                <span className="service-state">
                  <StatusTag status={status} label={label} />
                  <code className="muted">{c.status}</code>
                </span>
              </div>
              );
            })}
          </Section>
        }
        side={
          <Section title="Dependencies" actions={health.data && (
            <StatusTag status={allUp ? "confirmed" : "pending"} label={allUp ? "All up" : "Degraded"} />
          )}>
            <Failure error={health.error} what="Health check" />
            {health.loading && !health.data && <p className="pad muted" role="status">Checking the dependencies…</p>}
            {health.data && <Facts items={[
              ...Object.entries(health.data.checks).map(([name, state]) => [CHECK[name] ?? name, STATE[state] ?? state] as const),
              ...background.map(([name, state]) => [BACKGROUND[name] ?? name, RUNS[state] ?? state] as const),
              ...(fees ? [["Account that pays network fees", FEES[fees] ?? fees] as const] : []),
            ]} />}
            <div className="actions"><button type="button" onClick={health.reload}>Check again</button></div>
          </Section>
        } />
    </>
  );
}
