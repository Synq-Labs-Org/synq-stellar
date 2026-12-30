import { useState, type ReactNode } from "react";
import type { CompileMandateResponse, Mandate } from "@sync-stellar/schemas";
import { ApprovalRefused, verifyLegacyContractsOnChain } from "../lib/approval.ts";
import { rememberGroupContracts } from "../lib/asset-groups-known.ts";
import { api } from "../lib/api.ts";
import { usdc, percent } from "../lib/amount.ts";
import { useAction, useNow, useResource } from "../lib/hooks.ts";
import { fromUnix, networkName } from "../lib/network.ts";
import { agentPublicKey, NO_AGENT_PIN_MESSAGE, TOKENS } from "../lib/pins.ts";
import { fieldLabel, showValue } from "../lib/preferences.ts";
import type { Status } from "../lib/status.ts";
import type { Names } from "../types.ts";
import { ApprovalReview } from "../ui/ApprovalReview.tsx";
import { Columns, Facts, Failure, Field, Notice, Pill, Section, StatusTag } from "../ui/components.tsx";
import { VaultAddressWarning } from "../ui/VaultAddressWarning.tsx";

const STATE: Record<Mandate["state"], [Status, string]> = {
  DRAFT: ["pending", "Draft, not proposed on chain"], PROPOSED: ["submitted", "Proposed"], AWAITING_APPROVAL: ["submitted", "Awaiting approval"],
  APPROVED: ["submitted", "Approved, not active yet"], ACTIVE: ["confirmed", "Active"], REJECTED: ["failed", "Rejected"],
  EXPIRED: ["failed", "Expired"], SUPERSEDED: ["failed", "Superseded"], PAUSED: ["unknown", "Paused"],
};
const OPEN = new Set<Mandate["state"]>(["DRAFT", "PROPOSED", "AWAITING_APPROVAL"]);
const money = (atoms: string): string => `${usdc(atoms)} (${atoms} atoms at 7 decimals)`;

/** Every economic term, as label and text, so that two versions can be compared line by line. */
export function terms(m: Mandate): [string, string][] {
  const p = m.params;
  return [
    ["Objective", m.terms.objective],
    ["Horizon", `${m.terms.horizonDays} days`],
    ["Longest exit", `${m.terms.maxExitDays} days`],
    ["Protocols", m.terms.protocols.join(", ") || "none"],
    ["Network", `${networkName(p.networkId)} ${p.networkId}`],
    ["Vault", p.vault],
    ["Authority contract", p.authority],
    ["Asset", p.asset],
    ["Voters", p.members.join("\n")],
    ["Allowed pools", p.pools.map((x) => `${x.pool} (code ${x.wasmHash}) at most ${percent(x.maxExposureBps)}`).join("\n") || "none"],
    ["Borrowing", p.debt ? `${p.debt.asset}, at most ${money(p.debt.maxDebt)}, health at least ${percent(p.debt.minHealthBps)}` : "not permitted"],
    ["Kept liquid", `at least ${percent(p.minLiquidBps)}`],
    ["Largest single action", money(p.maxAction)],
    ["Spend limit", `${money(p.maxPeriodSpend)} per ${p.periodSecs} seconds`],
    ["Agent budget", money(p.agentBudget)],
    ["Agent", p.agent],
    ["Agent authority ends", fromUnix(p.agentExpiresAt)],
    ["Price limits", `at most ${p.oracleMaxAge} seconds old, ${percent(p.oracleMaxDevBps)} deviation`],
    ["Approve before", fromUnix(p.approvalDeadline)],
    ["Mandate ends", fromUnix(p.expiresAt)],
    ["Terms hash", p.termsHash],
  ];
}

/** The terms read first. The rest are one click away, under a label that says so. */
const IN_FORCE = ["Largest single action", "Spend limit", "Protocols", "Borrowing", "Mandate ends"];
const FIRST_VERSION = ["Objective", "Kept liquid", ...IN_FORCE, "Approve before"];

function Meter({ label, value, bps, hue }: { label: string; value: string; bps: number | null; hue: number }) {
  return (
    <div className="meter">
      <span>{label}</span>
      <strong>{value}</strong>
      {bps !== null && <span className={`track hue-${hue}`} aria-hidden="true"><span style={{ width: `${Math.min(bps / 100, 100)}%` }} /></span>}
    </div>
  );
}

export function MandateCard({ mandate, previous, now, onApprove, onPropose, onActivate }: {
  mandate: Mandate; previous: Mandate | null; now: number; onApprove: () => void; onPropose?: () => void; onActivate?: () => void;
}) {
  const expired = OPEN.has(mandate.state) && Number(mandate.params.approvalDeadline) * 1000 <= now;
  const [status, label] = expired ? (["failed", "Approval deadline passed"] as const) : STATE[mandate.state];
  const open = !expired && (OPEN.has(mandate.state) || mandate.state === "APPROVED");
  const inForce = mandate.state === "ACTIVE" || mandate.state === "PAUSED";
  const before = new Map(previous ? terms(previous) : []);
  const all = terms(mandate);
  const changed = previous ? all.filter(([name, value]) => before.get(name) !== value).map(([name]) => name) : [];
  const first = inForce ? IN_FORCE : !open ? [] : previous ? changed : FIRST_VERSION;
  const show = ([name, value]: [string, string]): [string, ReactNode] => [name, (
    <>
      <span className="value">{value}</span>
      {previous && before.get(name) !== value && <span className="was">Changed from version {previous.version}: {before.get(name)}</span>}
    </>
  )];
  const shown = all.filter(([name]) => first.includes(name)).map(show);
  const rest = all.filter(([name]) => !first.includes(name)).map(show);
  const { minLiquidBps, pools, agentBudget } = mandate.params;
  const mostInPool = pools.length ? Math.max(...pools.map((x) => x.maxExposureBps)) : null;
  return (
    <Section title={mandate.state === "ACTIVE" ? `In force now: version ${mandate.version}` : `Version ${mandate.version}`}
      actions={<StatusTag status={status} label={label} />} card={!open} proposed={open}>
      {open && previous && <p className="headline">{changed.length} of {all.length} terms differ from version {previous.version}</p>}
      {open && <p className="muted">Approve before {fromUnix(mandate.params.approvalDeadline)}.</p>}
      {inForce && (
        <div className="meters">
          <Meter label="Kept liquid, at least" value={percent(minLiquidBps)} bps={minLiquidBps} hue={0} />
          <Meter label="Most in one pool" value={mostInPool === null ? "No pool allowed" : percent(mostInPool)} bps={mostInPool} hue={1} />
          <Meter label="Agent budget" value={usdc(agentBudget)} bps={null} hue={2} />
        </div>
      )}
      {shown.length > 0 && <Facts items={shown} />}
      {mandate.state === "AWAITING_APPROVAL" && !expired && (
        <div className="actions"><Pill kind="pri" onClick={onApprove}>Review and approve</Pill></div>
      )}
      {mandate.state === "DRAFT" && !expired && onPropose && (
        <div className="actions"><Pill kind="pri" onClick={onPropose}>Review and propose on chain</Pill></div>
      )}
      {mandate.state === "APPROVED" && onActivate && (
        <div className="actions"><Pill kind="pri" onClick={onActivate}>Activate</Pill></div>
      )}
      {expired && <p className="pad muted">This version can no longer be approved. A new version is needed.</p>}
      <details>
        <summary>{shown.length ? "See every term" : `See every term of version ${mandate.version}`}</summary>
        <Facts items={[["Mandate hash", <code>{mandate.id}</code>], ...rest]} />
      </details>
      <details>
        <summary>Server summary</summary>
        <pre className="summary">{mandate.summary}</pre>
      </details>
    </Section>
  );
}

/** Your own limits, in brief. The full list is on the Preferences page. */
function PreferenceSummary({ groupId }: { groupId: string }) {
  const loaded = useResource(`preferences:${groupId}`, (signal) => api("getPreferences", { params: { id: groupId }, signal }));
  const record = loaded.data?.preference ?? null;
  return (
    <Section title="Your preferences" actions={record && (record.status === "CONFIRMED"
      ? <StatusTag status="confirmed" label="Confirmed" />
      : <StatusTag status="pending" label="Candidate, not confirmed" />)}>
      <Failure error={loaded.error} what="Preferences" />
      {loaded.loading && !loaded.data && <p className="pad muted" role="status">Reading your preferences…</p>}
      {loaded.data && !record && <p className="pad muted">None read yet.</p>}
      {record && (
        <Facts items={(["objective", "minLiquidBps", "maxExitDays"] as const).map((name) => {
          const entry = record.preferences[name];
          return [fieldLabel(name), entry?.status === "set" ? showValue(name, entry.value) : "Unresolved"] as const;
        })} />
      )}
      <a className="link" href={`#/g/${groupId}/preferences`}>Review or change</a>
    </Section>
  );
}

function Conflicts({ conflicts, names }: { conflicts: Extract<CompileMandateResponse, { outcome: "CONFLICTS" }>["conflicts"]; names: Names }) {
  return (
    <Notice tone="warn">
      <strong>No mandate was made. These need to be settled first.</strong>
      <ul>
        {conflicts.map((c, i) => (
          <li key={i}>
            {c.type.toLowerCase().replace(/_/g, " ")}
            {c.field && `: ${fieldLabel(c.field)}`}
            {c.fields && `: ${c.fields.map(fieldLabel).join(", ")}`}
            {c.protocol && `: ${c.protocol}`}
            {c.reason && ` (${c.reason})`}
            {c.values
              ? <ul>{c.values.map((v) => <li key={v.userId}><bdi>{names(v.userId)}</bdi>: {showValue(c.field ?? "", v.value)}</li>)}</ul>
              : <span className="muted"> {c.members.map(names).join(", ")}</span>}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

/** The group's own contracts. Creating them is sponsored and signs nothing of a member's. */
function Contracts({ groupId, canDeploy }: { groupId: string; canDeploy: boolean }) {
  const found = useResource(`deployment:${groupId}`, (signal) => api("groupDeployment", { params: { id: groupId }, signal }));
  const create = useAction();
  const d = found.data;
  const rows = d?.contracts.map((c) => (
    <div className="row" key={c.role}>
      <StatusTag status={c.transaction?.finality === "CONFIRMED" || d.status === "READY" ? "confirmed" : "pending"} label={c.role} />
      <code className="grow">{c.address}</code>
    </div>
  ));
  return (
    <Section title="Group contracts">
      {found.loading && !d && <p className="pad muted" role="status">Reading the group’s contracts…</p>}
      {d && (d.status === "READY" && d.contracts.length > 0 ? (
        <details>
          <summary>{d.contracts.length} contracts, ready</summary>
          {rows}
        </details>
      ) : rows)}
      {!!d?.contracts.length && <VaultAddressWarning use="Deposit" />}
      {d && d.status !== "READY" && canDeploy && (
        <div className="actions">
          <button type="button" disabled={create.busy} onClick={() => void create.run(groupId, async (key) => {
            found.set(await api("deployGroup", { params: { id: groupId }, body: {}, key }));
          })}>{d.status === "NOT_STARTED" ? "Create the group's contracts" : "Continue creating"}</button>
          <p className="muted">Every member needs a smart account first. The members at this moment are the founding voters.</p>
        </div>
      )}
      {d && d.status !== "READY" && !canDeploy && (
        <p className="muted">Only the person who made this group can set up its contracts.</p>
      )}
      <Failure error={found.error ?? create.error} what="Group contracts" />
    </Section>
  );
}

/** One planner run at a time. The verdict is the kernel's; nothing here has moved until Activity reads Confirmed. */
function Agent({ groupId }: { groupId: string }) {
  const runs = useResource(`runs:${groupId}`, (signal) => api("agentRuns", { params: { id: groupId }, signal }));
  const run = useAction();
  return (
    <Section title="Agent">
      <div className="actions">
        <button type="button" disabled={run.busy} onClick={() => void run.run(groupId, async (key) => {
          await api("runAgent", { params: { id: groupId }, body: {}, key });
          runs.reload();
        })}>Run the planner</button>
      </div>
      {runs.data?.runs.map((r) => (
        <div className="row" key={r.runId}>
          <code>{r.verdict}</code>
          <span className="grow">{r.summary} <span className="muted">{r.planner}{r.reasons.length ? `: ${r.reasons.join(", ")}` : ""}</span></span>
        </div>
      ))}
      <Failure error={run.error ?? runs.error} what="Agent" />
    </Section>
  );
}

export function Mandates({ groupId, names, revision, revoked = [], canDeploy = false }: { groupId: string; names: Names; revision: string; /** Mandates whose agent the group's events say is revoked. */ revoked?: readonly string[]; canDeploy?: boolean }) {
  const list = useResource(`mandates:${groupId}`, (signal) => api("listMandates", { params: { id: groupId }, signal }), undefined, revision);
  const [hours, setHours] = useState("24");
  const [days, setDays] = useState("30");
  const [conflicts, setConflicts] = useState<Extract<CompileMandateResponse, { outcome: "CONFLICTS" }>["conflicts"] | null>(null);
  const [review, setReview] = useState<{ kind: "MANDATE_APPROVAL" | "MANDATE_PROPOSE"; mandate: Mandate } | { kind: "PAUSE" | "AGENT_REVOKE" } | null>(null);
  const [activationBlock, setActivationBlock] = useState<{ mandate: Mandate; problems: string[]; retryable: boolean } | null>(null);
  const activate = useAction();
  const compile = useAction();
  const now = useNow();
  const mandates = [...(list.data?.mandates ?? [])].sort((a, b) => b.version - a.version);
  const inForce = mandates.find((m) => m.state === "ACTIVE" || m.state === "PAUSED");
  // Said by the group's events: the list itself does not carry it.
  const agentRevoked = !!inForce && revoked.includes(inForce.id);
  const missingAgent = agentPublicKey() === null;

  const activateOne = (m: Mandate) => {
    setActivationBlock(null);
    void activate.run(m.id, async (key) => {
      try {
        const pinned = agentPublicKey();
        if (!pinned) throw new ApprovalRefused([NO_AGENT_PIN_MESSAGE]);
        if (m.params.agent !== pinned) throw new ApprovalRefused(["The rules name another agent than this app trusts."]);
        if (m.params.asset !== TOKENS.USDC) throw new ApprovalRefused(["The mandate names another asset than USDC."]);
        const d = await api("groupDeployment", { params: { id: groupId } });
        if (d.status !== "READY" || !d.vault || !d.mandate || !d.authority) throw new ApprovalRefused(["This group's contracts are not ready yet."]);
        if (m.params.vault !== d.vault || m.params.authority !== d.authority) throw new ApprovalRefused(["The mandate names different group contracts."]);
        const contracts = { vault: d.vault, mandate: d.mandate, authority: d.authority };
        await verifyLegacyContractsOnChain(contracts);
        rememberGroupContracts(groupId, contracts);
      } catch (failure) {
        if (failure instanceof ApprovalRefused) setActivationBlock({ mandate: m, problems: failure.problems, retryable: failure.retryable });
        else setActivationBlock({ mandate: m, problems: ["This group's contracts could not be checked right now. Try again in a moment."], retryable: true });
        return;
      }
      await api("activateMandate", { params: { id: m.id }, body: {}, key });
      list.reload();
    });
  };

  if (review) {
    const params = { id: groupId };
    return (
      <ApprovalReview
        expected={{ ...review, groupId }}
        prepare={(key) => "mandate" in review
          ? api(review.kind === "MANDATE_APPROVAL" ? "approveMandate" : "proposeMandate", { params: { id: review.mandate.id }, body: {}, key })
          : api(review.kind === "PAUSE" ? "pause" : "revokeAgent", { params, body: {}, key })}
        onClose={() => { setReview(null); list.reload(); }} />
    );
  }

  const windowSeconds = Math.round(Number(hours) * 3600);
  const durationSeconds = Math.round(Number(days) * 86400);
  return (
    <Columns
      main={
        <>
          {missingAgent && <Notice tone="warn">{NO_AGENT_PIN_MESSAGE}</Notice>}
          {activationBlock && (
            <Notice tone="error">
              <ul>{activationBlock.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
              {activationBlock.retryable && <button type="button" onClick={() => activateOne(activationBlock.mandate)}>Try again</button>}
            </Notice>
          )}
          <Failure error={activate.error} what="Activating the mandate" />
          <Failure error={list.error} what="Mandates" />
          {list.loading && !list.data && <p className="pad muted" role="status">Reading the mandates…</p>}
          {list.data && mandates.length === 0 && <p className="pad muted">No mandate versions yet.</p>}
          {mandates.map((m, i) => (
            <MandateCard key={m.id} mandate={m} previous={mandates[i + 1] ?? null} now={now}
              onApprove={() => setReview({ kind: "MANDATE_APPROVAL", mandate: m })}
              onPropose={() => setReview({ kind: "MANDATE_PROPOSE", mandate: m })}
              onActivate={() => activateOne(m)} />
          ))}
          <Agent groupId={groupId} />
        </>
      }
      side={
        <>
          <PreferenceSummary groupId={groupId} />
          <Section title="Stop controls">
            <p className="muted">Each is a transaction you review and sign. Pausing needs a new mandate to resume.</p>
            {inForce?.state === "PAUSED" && <Notice tone="warn">The group is paused.</Notice>}
            {agentRevoked && <Notice tone="warn">The agent is revoked.</Notice>}
            {/* What is done already is not offered again. */}
            <div className="stops">
              {inForce?.state !== "PAUSED" && <Pill kind="bg" onClick={() => setReview({ kind: "PAUSE" })}>Pause the group</Pill>}
              {!agentRevoked && <Pill kind="bg" icon="cross" onClick={() => setReview({ kind: "AGENT_REVOKE" })}>Revoke the agent</Pill>}
            </div>
          </Section>
          <Section title="Make a new version">
            <form className="inline" onSubmit={(e) => {
              e.preventDefault();
              setConflicts(null);
              void compile.run(crypto.randomUUID(), async (key) => {
                const result = await api("compileMandate", { params: { id: groupId }, body: { approvalWindowSeconds: windowSeconds, durationSeconds }, key });
                if (result.outcome === "CONFLICTS") setConflicts(result.conflicts);
                else list.reload();
              });
            }}>
              <Field label="Approval window (hours)">{(id) => <input id={id} type="number" min="1" max="168" required value={hours} onChange={(e) => setHours(e.target.value)} />}</Field>
              <Field label="Duration (days)">{(id) => <input id={id} type="number" min="1" max="365" required value={days} onChange={(e) => setDays(e.target.value)} />}</Field>
              <Pill type="submit" kind="sur" icon="plus" className="compile" disabled={compile.busy}>Compile from confirmed preferences</Pill>
            </form>
            <p className="muted">Compiling makes a candidate. It executes nothing.</p>
            {conflicts && <Conflicts conflicts={conflicts} names={names} />}
            <Failure error={compile.error} what="Compiling the mandate" />
          </Section>
          <Contracts groupId={groupId} canDeploy={canDeploy} />
        </>
      } />
  );
}
