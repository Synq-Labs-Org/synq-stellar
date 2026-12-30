import { usdc } from "../../lib/amount.ts";
import { Section } from "../../ui/components.tsx";
import { DeveloperLiquidity, Loaded, words } from "../../ui/strategies/parts.tsx";
import type { Outlook, Proposal, Resource } from "../../ui/strategies/types.ts";

const ACTION = {
  SUPPLY: "Lend to", WITHDRAW: "Withdraw from", SUPPLY_COLLATERAL: "Post collateral to", WITHDRAW_COLLATERAL: "Take collateral from",
  BORROW: "Borrow from", REPAY: "Repay to", ENTER: "Enter", EXIT: "Exit",
} as const;

const net = (o: Outlook): bigint => BigInt(o.fixedYieldAtoms) + BigInt(o.variableYieldAtoms) - BigInt(o.costAtoms);
const signed = (atoms: bigint): string => (atoms < 0n ? `-${usdc(-atoms)}` : usdc(atoms));

/** A strategy's name ends in its contract, which is shown short so that the name and the amount stay readable. */
const brief = (name: string): string => name.replace(/C[A-Z2-7]{55}$/, (id) => `${id.slice(0, 6)}…${id.slice(-6)}`);

/** Keeps a figure on one line with its unit. */
const whole = (text: string): string => text.replaceAll(" USDC", "\u00a0USDC");

type Compared = Proposal & Required<Pick<Proposal, "horizonDays" | "nothing" | "proposed">>;
const compared = (p: Proposal): p is Compared => p.horizonDays !== undefined && !!p.nothing && !!p.proposed;

function Compare({ proposal }: { proposal: Compared }) {
  const rows: [string, (o: Outlook) => string][] = [
    ["Fixed yield", (o) => usdc(o.fixedYieldAtoms)],
    ["Variable yield", (o) => usdc(o.variableYieldAtoms)],
    ["Cost to switch", (o) => usdc(o.costAtoms)],
    ["Yield less cost", (o) => signed(net(o))],
    ["Cash left idle", (o) => usdc(o.idleAtoms)],
  ];
  const scenarios = [...new Set([...proposal.nothing.stress, ...proposal.proposed.stress].map((s) => s.scenario))];
  const loss = (o: Outlook, scenario: string): string => {
    const s = o.stress.find((x) => x.scenario === scenario);
    if (!s) return "Not computed";
    return `${usdc(s.lossAtoms)}${s.breaches.length ? `, breaks: ${s.breaches.map(words).join(", ")}` : ""}`;
  };
  return (
    <div className="scroll" tabIndex={0} role="region" aria-label="Comparison with doing nothing">
      <table className="compare">
        <thead><tr><th scope="col">Estimates over {proposal.horizonDays} days</th><th scope="col">Do nothing</th><th scope="col">Proposed</th></tr></thead>
        <tbody>
          {rows.map(([name, show]) => (
            <tr key={name}><th scope="row">{name}</th><td>{whole(show(proposal.nothing))}</td><td>{whole(show(proposal.proposed))}</td></tr>
          ))}
          {scenarios.map((s) => (
            <tr key={s}><th scope="row">Loss if {words(s).toLowerCase()}</th><td>{loss(proposal.nothing, s)}</td><td>{loss(proposal.proposed, s)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ProposedMove({ resource, onRetry }: { resource: Resource<Proposal | null>; onRetry?: () => void }) {
  return (
    <Section title="Proposed move" proposed={resource.state === "ready" && !!resource.data?.moves.length}>
      <Loaded resource={resource} what="The proposal" onRetry={onRetry}>
        {(proposal) => !proposal || proposal.moves.length === 0 ? (
          <p className="pad muted">No move is proposed. Doing nothing is the current choice.</p>
        ) : (
          <>
            <p className="pad">
              {proposal.queued
                ? `Queued for the agent to carry out and not confirmed yet (${words(proposal.queued).toLowerCase()}).`
                : "A proposal, not an action."} Nothing on this screen moves money.
            </p>
            {proposal.moves.map((m, i) => (
              <div className="row move" key={i}>
                <span className="grow">{ACTION[m.action]} <strong title={m.strategy}>{brief(m.strategy)}</strong></span>
                {m.developerLiquidity && <DeveloperLiquidity />}
                <span>{usdc(m.amountAtoms)}</span>
              </div>
            ))}
            {compared(proposal) ? (
              <>
                <Compare proposal={proposal} />
                <p className="pad muted">Yields are estimates, not promises.</p>
              </>
            ) : <p className="pad muted">No yield or stress estimate was computed for this move.</p>}
            {proposal.reasons.length > 0 && <p className="pad muted">Why: {proposal.reasons.map(words).join("; ")}.</p>}
          </>
        )}
      </Loaded>
    </Section>
  );
}
