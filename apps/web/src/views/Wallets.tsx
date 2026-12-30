/**
 * A wallet the member already has: link it by proving its key, remove it, or pay from it. A linked wallet is a source
 * of money and nothing else. It never signs the member in and recovers nothing.
 */
import { useState, type FormEvent } from "react";
import type { LinkedWalletDto } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime, TESTNET_PASSPHRASE } from "../lib/network.ts";
import { useOnline } from "../lib/online.ts";
import { money, shortAddress, type HeldAsset } from "../lib/payments.ts";
import { plain } from "../lib/plain.ts";
import { startPayment } from "../lib/startPayment.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { connectTestnet, loadWallet } from "../lib/walletAdapter.ts";
import { WalletProblem } from "../ui/Approve.tsx";
import { Failure, Field, Notice, Pill, Section } from "../ui/components.tsx";
import { Icon } from "../ui/icons.tsx";
import { Confirm } from "../ui/Confirm.tsx";
import { ADDRESS, AmountField, amountOf, AssetChoice, FEE_LIMIT } from "../ui/PayFields.tsx";
import { ExampleNotice } from "../ui/PayParts.tsx";
import { Frame } from "./SetUpPayments.tsx";
import { unavailable } from "./Wallet.tsx";
import "../styles/setup.css";
import { keepSend, openSend, WalletSend } from "./WalletSend.tsx";

export function Wallets({ people }: { people: PeopleLive }) {
  const wallets = useResource("my-wallets", (signal) => api("myWallets", { signal }));
  const account = useResource("account", (signal) => api("account", { signal }));
  const remove = useAction();
  const [said, setSaid] = useState("");
  const [another, setAnother] = useState(false);
  const [paying, setPaying] = useState(() => openSend() !== null);
  const linked = wallets.data?.linked.filter((w) => w.status !== "REVOKED") ?? [];
  const usable = linked.filter((w) => w.status === "VERIFIED");
  const connecting = !!wallets.data && (linked.length === 0 || another);
  const done = () => { location.hash = "#/wallet"; };

  return (
    <Frame step="connect" corner={<a className="link" href="#/wallet">Back</a>}>
      <ExampleNotice />
      {!wallets.data && wallets.loading && <p className="muted" role="status">Reading your wallets…</p>}
      <Failure error={wallets.error} what="Your wallets" />
      {!!wallets.error && <button type="button" onClick={wallets.reload}>Try again</button>}
      {connecting || !wallets.data ? <LinkWallet onLinked={(w) => { setSaid(`Connected ${shortAddress(w.address)}. No money moved.`); setAnother(false); wallets.reload(); }} />
        : <h1>{linked.length > 1 ? "Your connected wallets" : "Wallet connected"}</h1>}
      {connecting && linked.length > 0 && <button type="button" className="link" onClick={() => setAnother(false)}>Cancel</button>}
      <Failure error={remove.error} what="Removing the wallet" />
      <p role="status" className="done">{said}</p>
      {linked.length > 0 && (
        <ul className="connected" aria-label="Connected wallets">
          {linked.map((w) => (
            <li key={w.id}>
              <Icon name="wallet" size={22} />
              <span className="grow">
                <code className="address">{w.address}</code>
                <span className="muted">{w.status === "VERIFIED" ? `Can pay. Proven ${dateTime(w.verifiedAt)}` : "Not usable now: connect it again"}</span>
              </span>
              <span className="danger"><Confirm label="Remove" name={`Remove wallet ${shortAddress(w.address)}`} yes="Remove" disabled={remove.busy}
                question={`Remove ${shortAddress(w.address)}? It moves no money. You can connect it again later.`}
                onYes={() => void remove.run(["remove", w.id], async (key) => {
                  await api("removeWallet", { params: { id: w.id }, body: {}, key });
                  setSaid(`Removed ${shortAddress(w.address)}. No money moved.`);
                  wallets.reload();
                })} /></span>
            </li>
          ))}
        </ul>
      )}
      {linked.length > 0 && !another && <>
        <p className="muted">It can pay. It can't open or recover anything in Sync.</p>
        <Pill kind="pri" onClick={done}>Done</Pill>
        {account.data && !account.data.smartAccount && <a className="link" href="#/setup">Also create a Sync wallet</a>}
        {usable.length > 0 && !paying && <button type="button" className="link" onClick={() => setPaying(true)}>Pay from it</button>}
        <button type="button" className="link" onClick={() => setAnother(true)}>Connect another</button>
      </>}
      {paying && usable.length > 0 && <div className="pay-from"><PayFrom people={people} linked={usable} /></div>}
    </Frame>
  );
}

/** The wallet in this browser is Freighter (through Varial): it is named, since that is what opens. */
function LinkWallet({ onLinked }: { onLinked: (wallet: LinkedWalletDto) => void }) {
  const action = useAction();
  const online = useOnline();

  /** One press: the wallet is asked for its address, then to sign the server's message, which moves nothing. */
  const connect = () => void action.run(["connect"], async (key) => {
    const wallet = await loadWallet();
    const address = await connectTestnet(wallet);
    // A new challenge each time: the server takes each one once.
    const challenge = await api("walletChallenge", { body: { address, method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE } });
    const signature = await wallet.signMessage(challenge.payload, address);
    onLinked(await api("walletVerify", { body: { challengeId: challenge.challengeId, networkPassphrase: TESTNET_PASSPHRASE, signature }, key }));
  });

  return (
    <>
      <h1>Connect your wallet</h1>
      <p className="wo-sub">It can pay. It can't open or recover anything in Sync.</p>
      <WalletProblem error={action.error} />
      {action.error instanceof ApiFailure && <Failure error={action.error} what="Connecting" />}
      <Pill kind="pri" disabled={action.busy || !online} onClick={connect}><Icon name="link" />{action.busy ? "Waiting for your wallet…" : "Connect Freighter"}</Pill>
      <p className="muted">You sign one message. No money moves.</p>
    </>
  );
}

type Into = "me" | "contact" | "address" | "deposit";

function PayFrom({ people, linked }: { people: PeopleLive; linked: LinkedWalletDto[] }) {
  const [walletId, setWalletId] = useState("");
  const [into, setInto] = useState<Into>("me");
  const [contact, setContact] = useState("");
  const [address, setAddress] = useState("");
  const [groupId, setGroupId] = useState("");
  const [asset, setAsset] = useState<HeldAsset>("USDC");
  const [amount, setAmount] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const online = useOnline();
  const balances = useResource("balances", (signal) => api("myBalances", { signal }));
  const groups = useResource("groups", (signal) => api("listGroups", { signal }));
  const wallet = linked.find((w) => w.id === walletId) ?? linked[0]!;
  const spendable = useResource(`spendable-${wallet.id}`, (signal) => api("walletSpendable", { params: { id: wallet.id }, signal }));
  const [sending, setSending] = useState(openSend);
  const [create, setCreate] = useState(false);
  const deposit = into === "deposit";
  // EURC is offered only for a wallet that holds it, and only as the wallet's own send: group deposits here are USDC.
  const euros = spendable.data?.eurcAtoms ?? null;
  const token: HeldAsset = deposit ? "USDC" : asset === "EURC" && euros === null ? "USDC" : asset;

  /** The address is on no account yet: paying it opens one, which is the member's to choose. */
  const missing = action.error instanceof ApiFailure && action.error.code === "DESTINATION_MISSING" && action.error.field !== "USDC" || create;

  if (unavailable(balances.error)) {
    return <Section title="Pay from a linked wallet"><Notice tone="warn"><strong>Paying is unavailable.</strong> This server does not have payments yet. Linking works.</Notice></Section>;
  }

  async function review(event: FormEvent): Promise<void> {
    event.preventDefault();
    setProblem(null);
    const value = amountOf(amount);
    if ("problem" in value) return setProblem(value.problem);
    let chosen: { personId: string } | { address: string } | { groupId: string };
    if (into === "me") {
      const mine = balances.data?.account?.address;
      if (!mine) return setProblem("You have no account address yet, so nothing can be paid into it.");
      chosen = { address: mine };
    } else if (into === "contact") {
      if (!contact) return setProblem("Choose a contact.");
      chosen = { personId: contact };
    } else if (into === "address") {
      if (!ADDRESS.test(address.trim())) return setProblem("A Stellar address is 56 characters and starts with G or C.");
      chosen = { address: address.trim() };
    } else {
      if (!groupId) return setProblem("Choose the group.");
      chosen = { groupId };
    }
    if (!("groupId" in chosen)) {
      // One classic transaction the wallet signs and pays for itself: no router and no fee of the app's.
      const payee = "personId" in chosen ? { type: "PERSON" as const, personId: chosen.personId } : { type: "ADDRESS" as const, address: chosen.address };
      const body = { walletId: wallet.id, payee, asset: token, amountAtoms: value.atoms, ...(create && missing ? { createAccount: true } : {}) };
      await action.run(body, async (key) => {
        const made = await api("createWalletSend", { body, key });
        const next = {
          id: made.id,
          expected: { source: wallet.address, destination: "address" in chosen ? chosen.address : "", asset: token, atoms: value.atoms, createAccount: body.createAccount === true },
        };
        keepSend(next);
        setSending(next);
      });
      return;
    }
    // A wallet pays the fee in the token it sends. Only a group deposit gets here, and those are never in EURC.
    if (token === "EURC") return;
    const common = { source: { type: "WALLET" as const, walletId: wallet.id }, amountAtoms: value.atoms, feeMode: token, maxFeeAtoms: (amountOf(FEE_LIMIT[token as "USDC" | "XLM"]) as { atoms: string }).atoms };
    await action.run([wallet.id, chosen, token, value.atoms], (key) => startPayment(
      { kind: "GROUP_DEPOSIT", ...common, groupId: chosen.groupId, asset: "USDC" },
      { kind: "GROUP_DEPOSIT", wallet: wallet.address, asset: token, atoms: value.atoms, feeMode: token, maxFeeAtoms: common.maxFeeAtoms, ...chosen },
      key,
    ));
  }

  if (sending) return <WalletSend send={sending} onClose={() => { setSending(null); spendable.reload(); }} />;

  return (
    <Section title="Pay from a linked wallet">
      <form className="send-form" onSubmit={(e) => void review(e)} noValidate>
        <Field label="Pay from">{(id) => (
          <select id={id} value={wallet.id} onChange={(e) => setWalletId(e.target.value)}>
            {linked.map((w) => <option key={w.id} value={w.id}>{shortAddress(w.address)}</option>)}
          </select>
        )}</Field>
        <code className="address">{wallet.address}</code>
        {spendable.data && (
          <p className="muted">
            Can send now: {money({ asset: "XLM", atoms: spendable.data.xlmAtoms })}
            {spendable.data.usdcAtoms === null ? " (this wallet holds no USDC)" : ` and ${money({ asset: "USDC", atoms: spendable.data.usdcAtoms })}`}.
            {euros !== null && ` It can also send ${money({ asset: "EURC", atoms: euros })}.`}{" "}
            The network keeps {money({ asset: "XLM", atoms: spendable.data.reserveStroops })} in reserve, and a fee comes out of what is left.
          </p>
        )}
        <Field label="Pay into">{(id) => (
          <select id={id} value={into} onChange={(e) => { setInto(e.target.value as Into); setProblem(null); }}>
            <option value="me">My account</option>
            <option value="contact">A contact</option>
            <option value="address">An address</option>
            <option value="deposit">My deposit in a group</option>
          </select>
        )}</Field>
        {into === "contact" && (
          <Field label="Contact">{(id) => (
            <select id={id} value={contact} onChange={(e) => setContact(e.target.value)}>
              <option value="">Choose a contact</option>
              {(people.data?.contacts ?? []).map((c) => <option key={c.userId} value={c.userId}>{plain(c.displayName)}{c.username ? ` (@${c.username})` : ""}</option>)}
            </select>
          )}</Field>
        )}
        {into === "address" && <Field label="Stellar address">{(id) => <input id={id} value={address} maxLength={56} autoComplete="off" spellCheck={false} onChange={(e) => setAddress(e.target.value)} />}</Field>}
        {(into === "contact" || into === "address") && <Notice tone="warn">What you pay becomes theirs. You cannot take it back or cancel it.</Notice>}
        {deposit && (
          <>
            <Failure error={groups.error} what="Your groups" />
            <Field label="Group">{(id) => (
              <select id={id} value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">Choose a group</option>
                {groups.data?.groups.map((g) => <option key={g.id} value={g.id}>{plain(g.name)}</option>)}
              </select>
            )}</Field>
            <p className="muted">The shares are credited to you. You cannot pay into another member's deposit from here; paying them directly makes the money theirs, and it cannot be taken back.</p>
          </>
        )}
        {deposit ? <p className="muted">Group deposits are in USDC.</p> : <AssetChoice<HeldAsset> legend="Asset" name="from-asset" value={token} onChange={setAsset} codes={euros === null ? ["XLM", "USDC"] : ["XLM", "USDC", "EURC"]} />}
        <div className="amount-hero"><AmountField label="Amount" hint={deposit ? `In ${token}. The fee is in ${token} too, at most ${FEE_LIMIT[token as "USDC" | "XLM"]}.` : `In ${token}. Your wallet also pays the network's fee in XLM.`} value={amount} onChange={(v) => { setAmount(v); setProblem(null); }} /></div>
        {problem && <p className="bad" role="alert">{problem}</p>}
        <Failure error={action.error} what="The payment" />
        {missing && (
          <label className="check"><input type="checkbox" checked={create} onChange={(e) => setCreate(e.target.checked)} />Open their account with this payment (at least 1 XLM)</label>
        )}
        <Pill type="submit" kind="pri" disabled={action.busy || !online}>{action.busy ? "Getting the fee…" : "Review"}</Pill>
      </form>
    </Section>
  );
}
