/** Alerts on this device (design safety-04 to 08). */
import type { AlertPreferences } from "@sync-stellar/schemas";
import { useCallback, useEffect, useState } from "react";
import { alertsState, alertsSupported, deviceEndpoint, turnOnAlerts, type AlertsState } from "../../lib/alerts.ts";
import { api } from "../../lib/api.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import { Failure, Notice, PageHeading, Pill } from "../../ui/components.tsx";
import "./safety.css";

const KINDS = [
  ["money", "Money for you", "Asks, payments, shares"],
  ["votes", "Votes and rules", "When yours is needed"],
  ["goals", "Goals", "Reached or missed"],
  ["messages", "Messages", "New chat messages"],
] as const;

export type Trouble = "failed" | "tested" | null;

export function AlertsView({ state, preferences, busy, note, onTurnOn, onToggle, onTest, onCheck }: {
  state: AlertsState | "loading" | "asking"; preferences: AlertPreferences; busy: boolean; note: Trouble;
  onTurnOn: () => void; onToggle: (next: AlertPreferences) => void; onTest: () => void; onCheck: () => void;
}) {
  const on = state === "on";
  return (
    <div className="safety-page">
      <PageHeading title="Alerts" lead="Alerts never show amounts." />
      {state === "loading" ? <p className="muted" role="status">Reading…</p> : (
        <ul className="safety-kinds">
          {KINDS.map(([kind, name, line]) => (
            <li key={kind}>
              <label>
                <span><span>{name}</span><small>{line}</small></span>
                <input type="checkbox" role="switch" checked={on && preferences[kind]} disabled={!on || busy}
                  onChange={(e) => onToggle({ ...preferences, [kind]: e.target.checked })} />
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className="safety-foot">
        {on && <><Notice>On for this device.</Notice><Pill kind="sur" disabled={busy} onClick={onTest}>Send a test</Pill></>}
        {on && note === "tested" && <p className="muted safety-line" role="status">Sent. It can take a moment.</p>}
        {state === "asking" && <><Notice>Say yes to your device&apos;s question.</Notice><Pill kind="pri" disabled>Waiting for your answer</Pill></>}
        {state === "off" && note !== "failed" && <Pill kind="pri" onClick={onTurnOn}>Turn on alerts</Pill>}
        {state === "off" && note === "failed" && <><Notice tone="warn">Alerts didn&apos;t turn on. Nothing changed.</Notice><Pill kind="pri" onClick={onTurnOn}>Try again</Pill></>}
        {state === "blocked" && <><Notice tone="warn">Alerts are blocked. Allow them in your phone&apos;s settings.</Notice><Pill kind="sur" onClick={onCheck}>Check again</Pill></>}
        {state === "unsupported" && <Notice tone="warn">This browser cannot show alerts. On an iPhone, add Sync to your home screen first.</Notice>}
        {state === "unavailable" && <Notice tone="warn">This server does not send alerts.</Notice>}
      </div>
    </div>
  );
}

export function AlertsPage() {
  const settings = useResource("alerts", (signal) => api("alertSettings", { signal }));
  const [endpoint, setEndpoint] = useState<string | null | undefined>(undefined);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState<Trouble>(null);
  const action = useAction();
  const read = useCallback(() => void deviceEndpoint().catch(() => null).then(setEndpoint), []);
  useEffect(read, [read]);
  const data = settings.data;
  const permission = alertsSupported() ? Notification.permission : "default";
  const state = asking ? "asking" as const : !data || endpoint === undefined ? "loading" as const
    : alertsState({ supported: alertsSupported(), permission, settings: data, endpoint });
  const reload = () => { read(); settings.reload(); };
  return (
    <>
      {!!settings.error && <Failure error={settings.error} what="Reading your alerts" />}
      <AlertsView state={state} preferences={data?.preferences ?? { money: true, votes: true, goals: true, messages: false }} busy={action.busy} note={note}
        onCheck={reload}
        onTurnOn={() => {
          if (asking || !data?.publicKey) return;
          setAsking(true);
          setNote(null);
          void turnOnAlerts(data.publicKey).then((answer) => { setAsking(false); setNote(answer === "failed" ? "failed" : null); reload(); });
        }}
        onToggle={(next) => void action.run(["alerts", next], async (key) => {
          await api("saveAlertPreferences", { body: next, key });
          settings.reload();
        })}
        onTest={() => void action.run(["test"], async (key) => { await api("testAlert", { body: {}, key }); setNote("tested"); })} />
      <Failure error={action.error} what="Saving" />
    </>
  );
}
