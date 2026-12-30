/** Where the vault reads prices. Fixed when the group is set up and part of no rules anyone signs. */
import type { AssetTermsView } from "@sync-stellar/schemas";
import { Facts, Notice } from "../../../ui/components.tsx";

/** Said on the page itself, not only inside the sheet: money is affected. */
export function PriceWarnings({ vault }: { vault: AssetTermsView["vault"] }) {
  if (!vault) return <Notice tone="warn">Where prices come from cannot be read from the ledger just now.</Notice>;
  return vault.matchesRegistry ? null : <Notice tone="error">The price sources are not the expected ones. Nothing is added or changed. Members can still leave.</Notice>;
}

export function Prices({ vault }: { vault: AssetTermsView["vault"] }) {
  return (
    <section>
      <h3 className="sub">Prices</h3>
      <p className="muted">These are fixed when the group is set up and are part of no rules anyone signs.</p>
      <PriceWarnings vault={vault} />
      {vault && (
        <>
          <Facts items={[
            ["Adding one coin at a price", vault.pricedDepositSwitch ? "Switched on for this group" : "Switched off for this group"],
            ["Price sources", vault.priceSources.length ? "Reflector and Chainlink" : "None: this group reads no price"],
          ]} />
          {vault.priceSources.map((s) => (
            <details className="exact" key={s.reflector}>
              <summary>Addresses and feeds</summary>
              <Facts items={[
                ["Reflector", <code>{s.reflector}</code>], ["Chainlink", <code>{s.chainlink}</code>],
                ["XLM feed", <code>{s.feedXlm}</code>], ["USDC feed", <code>{s.feedUsdc}</code>],
              ]} />
            </details>
          ))}
        </>
      )}
    </section>
  );
}
