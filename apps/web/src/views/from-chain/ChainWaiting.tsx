/** The line on the wallet page while a transfer from another chain is not finished. */
import { grouped } from "../../lib/amount.ts";
import { walletIsAsking } from "../../lib/fromChain.ts";
import { Icon } from "../../ui/icons.tsx";
import { ENDED, type Current } from "./useFromChain.ts";
import "../../styles/from-chain.css";

function said(current: Exclude<Current, { kind: "none" }>): { amount: string | null; words: string } {
  if (current.kind === "unreadable") return { amount: null, words: "Not known" };
  const server = current.server;
  const amount = current.kind === "kept" ? current.kept.atoms : current.server.amountAtoms;
  if (server && ENDED.has(server.state)) return { amount, words: server.state === "RECOVERED" ? "Came back" : server.kind === "GROUP" ? "Added to the group" : "Arrived" };
  if (server?.state === "RECOVERY_NEEDED") return { amount, words: "Coming back" };
  if (server && ["BRIDGING", "AWAITING_ATTESTATION", "DESTINATION_PENDING"].includes(server.state)) return { amount, words: "On its way" };
  if (server?.state === "SOURCE_REJECTED") return { amount, words: "Needs a look" };
  if (current.kind === "elsewhere") return { amount, words: "Not known if sent" };
  const phase = current.kept.phase;
  if (phase === "sending" && walletIsAsking(current.kept.id)) return { amount, words: "Confirm in your wallet" };
  return { amount, words: phase === "sent" ? "On its way" : phase === "sending" || phase === "manual" ? "Not known if sent" : "Not sent yet" };
}

export function ChainWaiting({ current, onOpen }: { current: Current; onOpen: () => void }) {
  if (current.kind === "none") return null;
  const { amount, words } = said(current);
  return (
    <button type="button" className="chain-waiting" onClick={onOpen}>
      <span><strong>From another chain</strong><span className="muted">{words}</span></span>
      <span className="chain-waiting-amount">{amount === null ? "Not known" : `${grouped(amount)} USDC`}</span>
      <Icon name="right" size={18} />
    </button>
  );
}
