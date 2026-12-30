import { useState } from "react";
import { PREFERENCE_FIELDS, type PreferencesResponse } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { FIELDS, inputText, readInput, showValue, type FieldName, type Preference } from "../lib/preferences.ts";
import { Columns, Failure, Notice, Pill, Section, StatusTag } from "../ui/components.tsx";

export function Preferences({ groupId }: { groupId: string }) {
  const loaded = useResource(`preferences:${groupId}`, (signal) => api("getPreferences", { params: { id: groupId }, signal }));
  const [edits, setEdits] = useState<Partial<Record<FieldName, string>>>({});
  const extract = useAction();
  const confirm = useAction();
  const record = loaded.data?.preference ?? null;
  const candidate = record?.status === "CANDIDATE";

  const done = (response: PreferencesResponse | undefined): void => {
    if (!response) return;
    setEdits({});
    loaded.set(response);
  };

  const changed: Record<string, Preference> = {};
  const invalid: string[] = [];
  if (record) {
    for (const name of PREFERENCE_FIELDS) {
      const text = edits[name];
      const current = record.preferences[name];
      if (text === undefined || text === "" || (current?.status === "set" && text === inputText(name, current.value))) continue;
      const value = readInput(name, text);
      if (value === undefined) invalid.push(FIELDS[name].label);
      else changed[name] = { status: "set", value, unit: FIELDS[name].unit, sourceMessageIds: [] };
    }
  }

  const read = (
    <Pill kind="sur" icon="refresh" disabled={extract.busy} onClick={() => void extract.run(crypto.randomUUID(), async (key) =>
      done(await api("extractPreferences", { params: { id: groupId }, body: {}, key })))}>Read from my messages</Pill>
  );

  return (
    <Columns
      main={
        <Section title="Your preferences">
          <p className="muted">Your own limits. The group mandate is made from everyone’s.</p>
          <Failure error={loaded.error} what="Preferences" />
          {loaded.loading && <p className="pad muted">Loading…</p>}
          {loaded.data && !record && (
            <p className="pad">Write your limits in the chat, one per line, then choose “Read from my messages”.</p>
          )}
          {record && (
            <>
              <form onSubmit={(e) => {
                e.preventDefault();
                const body = { revision: record.revision, ...(Object.keys(changed).length ? { edits: changed } : {}) };
                void confirm.run(body, async (key) => done(await api("confirmPreferences", { params: { id: groupId }, body, key })));
              }}>
                <div className={candidate ? "pref-grid" : "pref-list"}>
                  {PREFERENCE_FIELDS.map((name) => {
                    const entry = record.preferences[name];
                    if (!entry) return null;
                    const id = `pref-${name}`;
                    const value = edits[name] ?? (entry.status === "set" ? inputText(name, entry.value) : "");
                    const change = (text: string): void => setEdits((all) => ({ ...all, [name]: text }));
                    const { input, label } = FIELDS[name];
                    return (
                      <div className={candidate ? "field" : "row"} key={name}>
                        <label htmlFor={candidate ? id : undefined} className={candidate ? undefined : "grow"}>{label}</label>
                        {!candidate ? (
                          <span className="value">{entry.status === "set" ? showValue(name, entry.value) : "Unresolved"}</span>
                        ) : input === "boolean" || input === "objective" ? (
                          <select id={id} value={value} onChange={(e) => change(e.target.value)}>
                            <option value="">Unresolved</option>
                            {(input === "boolean" ? ["yes", "no"] : ["CAPITAL_PRESERVATION", "INCOME", "GROWTH"]).map((o) => <option key={o}>{o}</option>)}
                          </select>
                        ) : (
                          <input id={id} value={value} placeholder="Unresolved" onChange={(e) => change(e.target.value)} />
                        )}
                        {entry.status === "unresolved" && <span className="tag warn">{entry.reason.toLowerCase().replace(/_/g, " ")}</span>}
                      </div>
                    );
                  })}
                </div>
                {candidate && (
                  <div className="pad">
                    {invalid.length > 0 && <Notice tone="error">Not an exact value: {invalid.join(", ")}</Notice>}
                    <p className="muted">Unresolved fields stay unresolved and block a mandate. Confirming signs nothing.</p>
                    <Pill kind="pri" icon="check" type="submit" disabled={confirm.busy || invalid.length > 0}>Confirm these preferences</Pill>
                  </div>
                )}
              </form>
              <Failure error={confirm.error} what="Confirming" />
            </>
          )}
        </Section>
      }
      side={
        <>
          <div className={candidate ? "pref-state candidate" : "pref-state"}>
            {record && (
              <>
                {record.status === "CONFIRMED"
                  ? <StatusTag status="confirmed" label={`Confirmed by you ${record.confirmedAt ? dateTime(record.confirmedAt) : ""}`} />
                  : <StatusTag status="pending" label="Candidate, not confirmed" />}
                <p className="muted">Revision {record.revision}, {record.extractor.kind} reader {record.extractor.name}</p>
              </>
            )}
            {read}
            <Failure error={extract.error} what="Reading preferences" />
          </div>
          <Section title="How to say it in chat">
            <pre className="summary">{Object.values(FIELDS).map((f) => f.key).join("\n")}</pre>
          </Section>
        </>
      } />
  );
}
