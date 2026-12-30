/**
 * The two questions before a group's contracts are set up, once everyone who should be a founder has joined: who the
 * founders are, and what the group holds. Neither can be changed afterwards.
 */
import { useState } from "react";
import { MODE_NAME } from "../../lib/asset-groups.ts";
import { useOnline } from "../../lib/online.ts";
import { Failure, Notice, Pill } from "../../ui/components.tsx";
import { CoinMark } from "../../ui/Coin.tsx";
import { coinsOf } from "../../lib/asset-groups.ts";
import { Icon } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { AddPeople } from "../AddPeople.tsx";
import { useGroupPage } from "../group/context.ts";
import { Faces, isolated } from "../group/start/faces.tsx";
import { StartOrb, Title } from "../group/start/flow.tsx";
import type { SetUpState } from "../group/start/setUp.ts";
import { AssetFailure, ModeChoice } from "./parts.tsx";

export function WhoStep({ setup, onYes }: { setup: SetUpState; onYes: () => void }) {
  const { groupId, me, people } = useGroupPage();
  const [inviting, setInviting] = useState(false);
  const [warned, setWarned] = useState(false);
  const { detail, members, invited, without, shown } = setup;
  const waiting = invited.map((i) => i.person.displayName);
  const yes = () => {
    if (waiting.length && !warned) return setWarned(true);
    setup.setConfirmed(shown);
    onYes();
  };
  return (
    <>
      <StartOrb groupId={groupId} mode={null} size="s" />
      <Title>Is everyone here?</Title>
      <Failure error={detail.error} what="Members" />
      {!!detail.error && <button type="button" onClick={detail.reload}>Try again</button>}
      {!detail.data && detail.loading && <p className="muted" role="status">Reading the members…</p>}
      {members.length > 0 && (
        <Faces label="Founders" people={[
          ...members.map((m) => ({
            userId: m.userId, name: m.userId === me ? "You" : m.displayName,
            note: !m.smartAccount ? "No wallet yet" : m.role === "CREATOR" ? "Made it" : "", amber: !m.smartAccount,
          })),
          ...invited.map((i) => ({ userId: i.person.userId, name: i.person.displayName, note: "Invited", dim: true })),
        ]} />
      )}
      {without.length > 0 && (
        <p className="start-line">{isolated(without.map((m) => (m.userId === me ? "You" : m.displayName)))} {without.length > 1 || without[0]!.userId === me ? "need" : "needs"} a wallet first, made under <a className="link" href="#/wallet">Wallet</a>.</p>
      )}
      {setup.confirmed !== null && setup.confirmed !== shown && <p className="start-amber" role="status">The members changed. Look again.</p>}
      <p className="start-amber"><Icon name="key" size={14} />These people start the group. This can't change later.</p>
      {warned && waiting.length > 0 ? (
        <>
          <p className="start-amber" role="status">{isolated(waiting)} {waiting.length > 1 ? "are" : "is"} not in yet and won't be a founder</p>
          <div className="start-actions">
            <Pill kind="sur" onClick={() => setWarned(false)}>Wait for {waiting.length > 1 ? "them" : <bdi>{waiting[0]}</bdi>}</Pill>
            <Pill kind="pri" disabled={!members.length || without.length > 0} onClick={yes}>Go on without {waiting.length > 1 ? "them" : <bdi>{waiting[0]}</bdi>}</Pill>
          </div>
        </>
      ) : (
        <Pill kind="pri" disabled={!members.length || without.length > 0} onClick={yes}>Yes, that's everyone</Pill>
      )}
      {people && <button type="button" className="start-quiet" onClick={() => setInviting(true)}>Invite more</button>}
      {inviting && people && (
        <Sheet title="Invite more" onClose={() => setInviting(false)}>
          <AddPeople groupId={groupId} members={members} people={people} />
        </Sheet>
      )}
    </>
  );
}

export function LockStep({ setup, onSetUp }: { setup: SetUpState; onSetUp: () => void }) {
  const { groupId } = useGroupPage();
  const online = useOnline();
  const [changing, setChanging] = useState(false);
  const [more, setMore] = useState(false);
  const { mode, priced, action } = setup;
  return (
    <>
      <StartOrb groupId={groupId} mode={mode} />
      <Title>Ready to lock in?</Title>
      <p className="start-line">Coins and founders stay for good.</p>
      {mode && !changing ? (
        <p className="start-coins">
          {coinsOf(mode).map((c) => <CoinMark key={c} coin={c} size={22} />)}
          <span>{MODE_NAME[mode]}</span>
          <button type="button" onClick={() => setChanging(true)}>Change</button>
        </p>
      ) : <ModeChoice value={mode} onChange={(next) => setup.choose(next, priced)} />}
      <AssetFailure error={setup.unstored} what="Keeping the choice" />
      {!online && <Notice tone="warn">You are offline.</Notice>}
      <AssetFailure error={action.error} what="Setting up the group" />
      <Pill kind="pri" disabled={action.busy || !mode || !online} onClick={onSetUp}>Set up</Pill>
      {mode === "MIXED" && (
        <>
          <button type="button" className="start-quiet" aria-expanded={more} onClick={() => setMore(!more)}>More options</button>
          {more && (
            <label className="check start-option">
              <input type="checkbox" checked={priced} onChange={(e) => setup.choose(mode, e.target.checked)} />
              <span>Allow adding one coin alone, at a price<small>For testing only.</small></span>
            </label>
          )}
        </>
      )}
    </>
  );
}
