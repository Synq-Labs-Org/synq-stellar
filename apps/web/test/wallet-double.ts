/**
 * A TEST DOUBLE of a browser wallet on Arc testnet. It signs and sends nothing. It lives only in tests and stories;
 * nothing the app is built from imports it.
 */
export const WALLET_ADDRESS = "0x1111111111111111111111111111111111111111";
export const OTHER_ADDRESS = "0x2222222222222222222222222222222222222222";

/** What the wallet double does when asked: `refuses` and `silent` are how a real one says no and says nothing. */
export type Answer = "ok" | "refuses" | "throws" | "silent";
export interface Double {
  chainId: number;
  account: string;
  units: bigint;
  native: bigint;
  allowance: bigint;
  /** Whether it knows Arc already. */
  knowsArc: boolean;
  connect: Answer;
  change: Answer;
  approve: Answer;
  burn: Answer;
  /** What the chain says of each kind of transaction once sent. */
  mined: { approve: "success" | "reverted" | null; burn: "success" | "reverted" | null };
  readable: boolean;
}

export function walletDouble(start: Partial<Double> = {}) {
  const state: Double = {
    chainId: 5042002, account: WALLET_ADDRESS, units: 100_000_000n, native: 100n * 10n ** 18n, allowance: 0n, knowsArc: true,
    connect: "ok", change: "ok", approve: "ok", burn: "ok", mined: { approve: "success", burn: "success" }, readable: true, ...start,
  };
  const sent: { from: string; to: string; data: string; value: string; hash: string; kind: "approve" | "burn" }[] = [];
  const asked: string[] = [];
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const answer = async <T>(how: Answer, value: () => T): Promise<T> => {
    if (how === "refuses") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
    if (how === "throws") throw Object.assign(new Error("Internal error"), { code: -32603 });
    if (how === "silent") return new Promise<T>(() => {});
    return value();
  };
  const hex = (n: bigint) => `0x${n.toString(16)}`;
  const provider = {
    async request({ method, params = [] }: { method: string; params?: unknown[] }): Promise<unknown> {
      asked.push(method);
      const arg = params[0] as Record<string, string>;
      switch (method) {
        case "eth_requestAccounts": return answer(state.connect, () => [state.account]);
        case "eth_accounts": return [state.account];
        case "eth_chainId": return hex(BigInt(state.chainId));
        case "wallet_switchEthereumChain":
          if (!state.knowsArc) throw Object.assign(new Error("Unrecognized chain"), { code: 4902 });
          return answer(state.change, () => { state.chainId = Number(arg.chainId); emit("chainChanged", arg.chainId); return null; });
        case "wallet_addEthereumChain":
          return answer(state.change, () => { state.knowsArc = true; state.chainId = Number(arg.chainId); emit("chainChanged", arg.chainId); return null; });
        case "eth_call": {
          if (!state.readable) throw new Error("no");
          return hex(arg.data!.startsWith("0x70a08231") ? state.units : state.allowance);
        }
        case "eth_getBalance": if (!state.readable) throw new Error("no"); return hex(state.native);
        case "eth_gasPrice": return hex(25_000_000_000n);
        case "eth_sendTransaction": {
          const kind = arg.data!.startsWith("0x095ea7b3") ? "approve" : "burn";
          const record = () => {
            const hash = `0x${String(sent.length + 1).padStart(64, "0")}`;
            sent.push({ from: arg.from!, to: arg.to!, data: arg.data!, value: arg.value!, hash, kind });
            if (kind === "approve" && state.mined.approve === "success") state.allowance = BigInt(`0x${arg.data!.slice(-64)}`);
            return hash;
          };
          // A wallet that says nothing may well have sent it.
          if ((state[kind] === "silent" || state[kind] === "throws")) record();
          return answer(state[kind], record);
        }
        case "eth_getTransactionReceipt": {
          const found = sent.find((t) => t.hash === (params[0] as string));
          const mined = found && state.mined[found.kind];
          return mined ? { status: mined === "success" ? "0x1" : "0x0" } : null;
        }
        case "eth_getTransactionByHash": {
          const found = sent.find((t) => t.hash === (params[0] as string));
          return found ? { to: found.to, input: found.data } : null;
        }
        default: throw Object.assign(new Error(method), { code: 4200 });
      }
    },
    on(event: string, listener: (value: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    removeListener(event: string, listener: (value: unknown) => void) { listeners.get(event)?.delete(listener); },
  };
  function emit(event: string, value: unknown) { listeners.get(event)?.forEach((l) => l(value)); }
  return {
    state, sent, asked, provider, emit,
    burns: () => sent.filter((t) => t.kind === "burn"),
    /** Announces itself as a browser wallet does (EIP-6963). Returns what takes it away again. */
    install(): () => void {
      const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "test-double", name: "Test double wallet" }, provider } }));
      window.addEventListener("eip6963:requestProvider", announce);
      announce();
      return () => window.removeEventListener("eip6963:requestProvider", announce);
    },
  };
}

/** jsdom has no Web Locks: one queue per name, as a browser keeps. */
export function installLocks(): void {
  const tails = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request<T>(name: string, work: () => T): Promise<T> {
        const next = (tails.get(name) ?? Promise.resolve()).then(() => work());
        tails.set(name, next.catch(() => {}));
        return next;
      },
    },
  });
}
