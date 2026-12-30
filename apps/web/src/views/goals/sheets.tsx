/** The sheets of a goal: putting money in, taking it back, cancelling. Each says what is signed before the passkey. */
import { useState, type ReactNode } from "react";
import type { AssetGroupDto, Goal } from "@sync-stellar/schemas";
import { ApiFailure } from "../../lib/api.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { verifyAssetContractsOnChain } from "../../lib/asset-groups-check.ts";
import { contractsOf } from "../../lib/asset-groups-operation.ts";
import { parseDecimal } from "../../lib/amount.ts";
import { goalApi } from "../../lib/goals-api.ts";
import { leftAtoms, myAtoms, sharesFor } from "../../lib/goals.ts";
import { useResource } from "../../lib/hooks.ts";
import { coinsOf, type Coin, type Mode } from "../../lib/asset-groups.ts";
import { useOnline } from "../../lib/online.ts";
import { shortAddress } from "../../lib/payments.ts";
import type { Names } from "../../types.ts";
import { Failure, Notice } from "../../ui/components.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { Choice } from "../group/money-tab/pieces.tsx";
import { useGoalFlow, type Flow, type Request } from "./flow.ts";
import { Amount, amountOf, dayOf, Lines, payeeName } from "./parts.tsx";

/** What a sheet shows under its figures: the one button, and what became of the press. */
export function Sign({ flow, label, waiting, failed, unsure, disabled, onPress, onClose, quiet }: {
  flow: Flow; label: string; waiting: string; failed: string; unsure: string; disabled: boolean; onPress: () => void; onClose: () => void; quiet?: ReactNode;
}) {
  const online = useOnline();
  const { state } = flow;
  if (state.at === "done") {
    return <><p className="goal-done" role="status">Done. It is confirmed on the network.</p><button type="button" className="goal-go" onClick={onClose}>Close</button></>;
  }
  if (state.at === "unsure") {
    return (
      <>
        <Notice tone="warn"><strong>Sent, not confirmed yet.</strong> {unsure}</Notice>
        <button type="button" className="goal-go" disabled={state.checking || !online} onClick={() => void flow.checkAgain()}>{state.checking ? "Checking…" : "Check again"}</button>
      </>
    );
  }
  const busy = state.at === "busy";
  return (
    <>
      {/* An earlier approval that may have gone through has its own "I have seen it", without which nothing new is made. */}
      {state.at === "failed" && (state.error instanceof ApiFailure && state.error.code.startsWith("EARLIER_APPROVAL")
        ? <Failure error={state.error} what={failed} /> : <Notice tone="error"><strong>{failed}</strong> {state.text}</Notice>)}
      {!online && <Notice tone="warn">You are offline. Nothing can be sent.</Notice>}
      <button type="button" className="goal-go" disabled={disabled || busy || !online} onClick={onPress}>
        {!busy ? label : state.step === "passkey" ? "Waiting for your passkey…" : state.step === "sending" ? waiting : "Getting it ready…"}
      </button>
      {quiet}
    </>
  );
}

interface SheetProps { goal: Goal; names: Names; onClose: () => void; onChanged: () => void }

const typed = (text: string, most: bigint | null): bigint | null => {
  const atoms = parseDecimal(text, 7);
  return atoms !== null && atoms > 0n && (most === null || atoms <= most) ? atoms : null;
};

/** The vault a share can come from, when the group has one and the reader has something in it. */
function useShare(goal: Goal, asset: AssetGroupDto | null) {
  const read = useResource(`goal-share:${goal.id}:${asset?.mode ?? "none"}`, async (signal) => {
    if (!asset?.mode) return null;
    const balances = await assetApi("assetBalances", { params: { id: goal.groupId }, signal });
    const claim = BigInt(goal.asset === "XLM" ? balances.me.claim.xlmAtoms : balances.me.claim.usdcAtoms);
    return { claim, shares: BigInt(balances.me.sharesAtoms) - BigInt(balances.me.lockedSharesAtoms) };
  });
  return read;
}

export function GiveSheet({ goal, names, onClose, onChanged, asset, fromVaultOnly = goal.fromVault }: SheetProps & {
  /** The group's vault, when it has one. */
  asset: AssetGroupDto | null; fromVaultOnly?: boolean;
}) {
  const flow = useGoalFlow(`${goal.id}:in`, onChanged, goal.pending.includes("in"), onChanged);
  const [text, setText] = useState("");
  const [source, setSource] = useState<"account" | "vault">(fromVaultOnly ? "vault" : "account");
  const share = useShare(goal, asset);
  const fromVault = source === "vault";
  const left = leftAtoms(goal);
  // A share that covers only part offers that part.
  const most = !fromVault ? left : share.data ? (share.data.claim < left ? share.data.claim : left) : null;
  const atoms = typed(text, fromVault ? most : left);
  const over = parseDecimal(text, 7) !== null && atoms === null && text !== "" && parseDecimal(text, 7)! > 0n;
  const locked = flow.state.at === "busy" || flow.state.at === "unsure" || flow.state.at === "done";
  const payee = payeeName(goal, names);

  const press = () => {
    if (atoms === null) return;
    void flow.start(fromVault ? vaultRequest(atoms) : {
      prepare: async (key) => ({
        operation: await goalApi("giveToGoal", { id: goal.id, key, body: { amountAtoms: String(atoms) } }),
        asked: { kind: "give", goal, amount: atoms },
      }),
    });
  };
  /** The vault is the one this app checked itself, and the figures are read again at the press. */
  function vaultRequest(amount: bigint): Request {
    return {
      prepare: async (key) => {
        const contracts = contractsOf(asset!);
        await verifyAssetContractsOnChain(contracts);
        const balances = await assetApi("assetBalances", { params: { id: goal.groupId } });
        const mine = BigInt(balances.me.sharesAtoms) - BigInt(balances.me.lockedSharesAtoms);
        const claim = BigInt(goal.asset === "XLM" ? balances.me.claim.xlmAtoms : balances.me.claim.usdcAtoms);
        // A thousandth more, so that a small move in what a share is worth does not leave it short.
        const shares = sharesFor(amount, mine, claim);
        if (shares === null) throw new Error("SHARE");
        const padded = shares + shares / 1000n + 1n;
        const spend = padded > mine ? mine : padded;
        const preview = await assetApi("assetExitPreview", { params: { id: goal.groupId }, query: { sharesAtoms: String(spend) } });
        const other = (value: string) => (BigInt(value) * 99n) / 100n;
        const minUsdc = goal.asset === "USDC" ? amount : other(preview.claim.usdcAtoms);
        const minXlm = goal.asset === "XLM" ? amount : other(preview.claim.xlmAtoms);
        const operation = await goalApi("giveToGoalFromVault", { id: goal.id, key, body: {
          amountAtoms: String(amount), sharesAtoms: String(spend), minUsdcAtoms: String(minUsdc), minXlmAtoms: String(minXlm),
        } });
        return { operation, asked: { kind: "give_from_vault", goal, amount, vault: contracts.vault, shares: spend, minUsdc, minXlm } };
      },
    };
  }

  const amount = atoms === null ? "" : ` ${amountOf(atoms, goal.asset)}`;
  return (
    <Sheet title={fromVault && goal.fromVault ? "Your part" : `To ${goal.title}`} onClose={onClose} stay={flow.state.at === "busy"}>
      <Amount value={text} onChange={setText} most={most} asset={goal.asset as Exclude<Coin, "EURC">} look={goal.id} disabled={locked} label="How much" />
      {asset?.mode && !fromVaultOnly && (coinsOf(asset.mode as Mode) as readonly string[]).includes(goal.asset) && (
        <Choice label="From" value={source} onChange={setSource} options={[["account", "Your account"], ["vault", "Your vault share"]]} />
      )}
      {over && <p className="goal-hint" role="status">{fromVault && most !== null && most < left ? "Your share does not reach that far." : `Only ${amountOf(left, goal.asset)} is still needed.`}</p>}
      <Lines lines={[
        ["To", <span key="to">{goal.payeeId && <>{payee} </>}<code title={goal.terms.payee}>{shortAddress(goal.terms.payee)}</code></span>],
        ...(fromVault ? [["From", "Your vault share"] as const,
          ["Your share now", share.data ? amountOf(share.data.claim, goal.asset) : share.loading ? "…" : "Not known"] as const] : []),
        ["After this", `${amountOf(BigInt(goal.raisedAtoms) + (atoms ?? 0n), goal.asset)} of ${amountOf(goal.terms.target, goal.asset)}`],
        ["Network fee", "None for you. Sync pays it."],
      ]} />
      <p className="goal-hint">
        {fromVault
          ? `It leaves your share now. Not covered by ${dayOf(goal.terms.deadline)}? It comes back to your wallet, not the vault. Anything above your amount goes to your wallet too.`
          : `Anyone can see what you put in. Until it is full you can take it back.`}
      </p>
      <Sign flow={flow} disabled={atoms === null || (fromVault && !share.data)} onPress={press} onClose={onClose}
        label={fromVault ? `Say yes${amount && ` to${amount}`} with passkey` : `Give${amount} with passkey`}
        waiting={fromVault ? "Moving it. This takes a few seconds." : "Sending. This takes a few seconds."}
        failed={fromVault ? "Your yes did not go through. Your share is as it was." : "It did not go through. Your money did not move."}
        unsure={fromVault ? "Do not say yes again until it is checked." : "Do not give again until it is checked."} />
    </Sheet>
  );
}

export function TakeBackSheet({ goal, onClose, onChanged }: SheetProps) {
  const flow = useGoalFlow(`${goal.id}:out`, onChanged, goal.pending.includes("out"), onChanged);
  const mine = myAtoms(goal);
  const [text, setText] = useState("");
  const atoms = typed(text, mine);
  const locked = flow.state.at === "busy" || flow.state.at === "unsure" || flow.state.at === "done";
  return (
    <Sheet title={`From ${goal.title}`} onClose={onClose} stay={flow.state.at === "busy"}>
      <Amount value={text} onChange={setText} most={mine} asset={goal.asset as Exclude<Coin, "EURC">} look={goal.id} disabled={locked} label="How much to take back" />
      <Lines lines={[
        ["To", goal.fromVault ? "Your wallet, not the vault" : "Your account"], ["You have in", amountOf(mine, goal.asset)],
        ["After this", amountOf(mine - (atoms ?? 0n), goal.asset)], ["Network fee", "None for you. Sync pays it."],
      ]} />
      <p className="goal-hint">You can take yours back until it is full.</p>
      <Sign flow={flow} disabled={atoms === null} onClose={onClose}
        onPress={() => atoms !== null && void flow.start({ prepare: async (key) => ({
          operation: await goalApi("takeBackFromGoal", { id: goal.id, key, body: { amountAtoms: String(atoms) } }),
          asked: { kind: "take_back", goal, amount: atoms },
        }) })}
        label={atoms === null ? "Take back with passkey" : `Take back ${amountOf(atoms, goal.asset)} with passkey`}
        waiting="Sending it back. This takes a few seconds." failed="It did not go through. It is still in the vault." unsure="Do not take it back again until it is checked." />
    </Sheet>
  );
}

export function CancelSheet({ goal, onClose, onChanged }: Omit<SheetProps, "names">) {
  const flow = useGoalFlow(`${goal.id}:cancel`, onChanged, goal.pending.includes("cancel"), onChanged);
  const givers = goal.givers.length;
  return (
    <Sheet title="Cancel the vault" onClose={onClose} stay={flow.state.at === "busy"}>
      <p className="goal-lead">Everyone gets their money back</p>
      <Lines lines={[
        ["Going back", amountOf(goal.raisedAtoms, goal.asset)], ["To", givers === 1 ? "1 person" : `${givers} people`],
        ["Network fee", "None for you. Sync pays it."],
      ]} />
      <p className="goal-hint">It cannot be opened again.</p>
      <Sign flow={flow} disabled={false} onClose={onClose}
        onPress={() => void flow.start({ prepare: async (key) => ({ operation: await goalApi("cancelGoal", { id: goal.id, key, body: {} }), asked: { kind: "cancel", goal } }) })}
        label="Cancel with passkey" waiting="Cancelling. This takes a few seconds." failed="It did not go through. The vault is as it was." unsure="Do not cancel again until it is checked."
        quiet={flow.state.at === "busy" ? null : <button type="button" className="goal-quiet" onClick={onClose}>Keep it</button>} />
    </Sheet>
  );
}

