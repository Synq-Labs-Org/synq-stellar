/** The rules as read from the bytes that are signed. Nothing here is the server's wording. */
import { useEffect, useState } from "react";
import type { AssetTermsDto } from "@sync-stellar/schemas";
import { ruleChanges, ruleSections } from "../../lib/asset-groups-rules.ts";
import { decodeParams, fromHex, type AssetParams } from "../../lib/asset-groups-params.ts";
import { readWritten, sha256Hex, type Written } from "../../lib/asset-groups-terms.ts";
import { Isolated } from "../../ui/Isolated.tsx";
import { Facts, Notice } from "../../ui/components.tsx";
import { changes as ruleDiff } from "../group/decisions-tab/plain.ts";

export function RulesWords({ params, written, before, nameOf, now }: {
  params: AssetParams; /** The written terms as the server sent them, checked here against the signed bytes, or as they were read by that check. */ written: string | Written | null;
  before?: AssetParams | null; nameOf: (address: string) => string; now: number;
}) {
  const names = [...(before?.members ?? []), ...params.members].map(nameOf);
  const isolated = (rows: readonly (readonly [string, string])[]) => rows.map(([label, value]) => [label, <Isolated key={label} names={names}>{value}</Isolated>] as const);
  // The dates move with every proposal, so they come after what somebody chose to change.
  const dates = (label: string) => (/: (?:Time to sign ends|Rules end)$/.test(label) ? 1 : 0);
  const changes = before ? ruleChanges(before, params, nameOf, now).sort(([a], [b]) => dates(a) - dates(b)) : [];
  const looser = before ? ruleDiff(before, params, nameOf).filter((c) => c.looser).map((c) => c.label) : [];
  return (
    <div className="rules-words">
      {before && (
        <>
          <h3 className="sub">What changes</h3>
          {looser.length > 0 && <Notice tone="warn"><strong>Looser than now:</strong> <Isolated names={names}>{looser.join("; ")}</Isolated></Notice>}
          {changes.length ? <Facts items={isolated(changes)} /> : <p className="muted">Nothing but the version and the times.</p>}
        </>
      )}
      {ruleSections(params, nameOf, now).map((s) => (
        <section key={s.title}>
          <h3 className="sub">{s.title}</h3>
          <Facts items={isolated(s.rows)} />
        </section>
      ))}
      <WrittenTerms text={written} termsHash={params.termsHash} />
    </div>
  );
}

/** Words members wrote themselves. They are signed with the rules, but no contract enforces them. */
function WrittenTerms({ text, termsHash }: { text: string | Written | null; termsHash: string }) {
  const [found, setRead] = useState<Written | null>(null);
  const read = text !== null && typeof text === "object" ? text : found;
  useEffect(() => {
    if (text !== null && typeof text === "object") return;
    let live = true;
    setRead(null);
    void readWritten(text, termsHash).then((w) => { if (live) setRead(w); });
    return () => { live = false; };
  }, [text, termsHash]);
  if (!read) return null;
  return (
    <section>
      <h3 className="sub">Written terms</h3>
      {read.kind === "TEXT" && <>
        <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{read.text}</p>
        <p className="muted">A promise between you, signed with the rules. Sync's contract does not check these words.</p>
      </>}
      {read.kind === "NONE" && <p className="muted">None.</p>}
      {read.kind === "MISSING" && <Notice tone="error">These rules refer to written terms that the server did not send.</Notice>}
      {read.kind === "CHANGED" && <Notice tone="error">The written terms the server sent are not the ones these rules refer to.</Notice>}
    </section>
  );
}

/** The terms inside a stored version, only if its bytes can be read and hash to the reference it is known by. */
export function useSignedTerms(told: AssetTermsDto | null): { params: AssetParams | null; unreadable: boolean } {
  const [read, setRead] = useState<{ of: string; params: AssetParams | null } | null>(null);
  const of = told ? `${told.hash} ${told.paramsXdr}` : "";
  useEffect(() => {
    if (!told) return;
    let live = true;
    void (async () => {
      let params: AssetParams | null = null;
      try {
        const bytes = fromHex(told.paramsXdr);
        if ((await sha256Hex(bytes)) === told.hash) params = decodeParams(bytes);
      } catch { /* shown as unreadable */ }
      if (live) setRead({ of, params });
    })();
    return () => { live = false; };
  }, [of]);
  const current = read?.of === of ? read : null;
  return { params: current?.params ?? null, unreadable: !!current && !current.params };
}
