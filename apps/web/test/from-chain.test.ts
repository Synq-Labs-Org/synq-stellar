// @vitest-environment jsdom
/**
 * LOCAL_UNIT. The rules of a transfer from another chain: every check broken one at a time, the wallet failing at each
 * step, and that the burn is asked of a wallet at most once. The wallet is a test double; nothing is sent anywhere.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArrivalBurn, ArrivalQuote } from "@sync-stellar/schemas";
import { switchToArc, shortOf, readFunds, discoverWallets, ARC_PARAMS } from "../src/lib/evmWallet.ts";
import { chainByDomain, CHAINS } from "../src/lib/chains.ts";
import { EVM_CHAINS } from "../../../plugins/cctp/src/chains.ts";
import {
  amountAtoms, approve, burn, drop, failedOnChain, finish, letGo, readKept, recordHash, setAside, showByHand, Stopped, takeCalls, type Why,
} from "../src/lib/fromChain.ts";
import { checkPersonalBurn, checkPersonalQuote } from "../src/lib/invoiceArrivals.ts";
import { json, refusal } from "./helpers.ts";
import { GUEST as OTHER_GUEST } from "./business-fixtures.ts";
import { CHAIN_ID, installLocks, OTHER_ADDRESS, someContract, transferOf, walletDouble, WALLET_ADDRESS } from "./chain-double.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

const ACCOUNT = someContract(7);
const OTHER = someContract(8);
const ATOMS = "250000000";
const fast = { everyMs: 0, tries: 3 };
/** One deadline for the quote and its calls, as a server keeps one. */
const made = () => transferOf(ACCOUNT, { expiresAt: EXPIRES });
const EXPIRES = Math.floor(Date.now() / 1000) + 23 * 3600;

let answer: () => Response | Promise<Response>;
let calls: number;
beforeEach(() => {
  installLocks();
  localStorage.clear();
  calls = 0;
  answer = () => json(made().burn);
  vi.stubGlobal("fetch", vi.fn(async () => { calls++; return answer(); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const why = async (work: Promise<unknown>): Promise<Why | "no stop"> => {
  try { await work; return "no stop"; } catch (error) { if (error instanceof Stopped) return error.why; throw error; }
};
const kept = () => {
  const found = readKept(ACCOUNT);
  if (!found || found === "unreadable") throw new Error("nothing kept");
  return found;
};
/** Calls held and approved, ready for the burn. */
async function approved(wallet = walletDouble()) {
  await takeCalls(ACCOUNT, made().quote, ATOMS, "k");
  await approve(wallet.provider, ACCOUNT, CHAIN_ID, WALLET_ADDRESS, fast);
  return wallet;
}

describe("the amount", () => {
  it.each([["25", "250000000"], ["0.000001", "10"], [" 1.5 ", "15000000"], ["10000000", "100000000000000"]])("takes %s exactly", (text, atoms) => {
    expect(amountAtoms(text)).toBe(atoms);
  });
  it.each(["", "0", "0.0000001", "1,5", "-1", "1e3", ".5", "01", "10000000.000001", "abc", "0x10"])("takes nothing from %j", (text) => {
    expect(amountAtoms(text)).toBeNull();
  });
});

const terms = { amountAtoms: ATOMS, account: ACCOUNT };
type Change = (quote: ArrivalQuote, burn: ArrivalBurn) => void;
const s = (q: ArrivalQuote) => q.summary!;
const r = (q: ArrivalQuote) => q.summary!.receiver!;
const flip = (data: string, at: number) => `${data.slice(0, at)}${data[at] === "1" ? "2" : "1"}${data.slice(at + 1)}`;

describe("each thing the page checks before anything is signed", () => {
  it("passes what the server's own builders make", async () => {
    const { quote, burn: calls } = transferOf(ACCOUNT);
    expect(await checkPersonalQuote(quote, terms, Date.now())).toEqual([]);
    expect(await checkPersonalBurn(calls, quote, terms, Date.now())).toEqual([]);
  });

  const broken: [string, Change][] = [
    ["chain of the quote", (q) => { s(q).sourceChainId = 1; }],
    ["pair", (q) => { q.pair!.id = "base:stellar-testnet"; }],
    ["amount", (q) => { s(q).burnAmountAtoms = "250000010"; }],
    ["amount on the other chain", (q) => { s(q).burnAmountCctp = "250000000"; }],
    ["least received", (q) => { s(q).minReceivedAtoms = "1"; }],
    ["fee", (q) => { s(q).maxFeeAtoms = "10"; }],
    ["who is paid", (q) => { s(q).payee = OTHER; }],
    ["where it goes back", (q) => { s(q).recovery = OTHER; }],
    ["kind of recipient", (q) => { s(q).recipientType = "ACCOUNT"; }],
    ["deadline passed", (q) => { q.expiresAt = Math.floor(Date.now() / 1000) + 60; r(q).expiresAt = q.expiresAt; }],
    ["deadline too far", (q) => { q.expiresAt = Math.floor(Date.now() / 1000) + 48 * 3600; r(q).expiresAt = q.expiresAt; }],
    ["contract code", (q) => { r(q).codeHash = "00".repeat(32); }],
    ["network", (q) => { r(q).networkPassphrase = "Public Global Stellar Network ; September 2015"; }],
    ["destination coin", (q) => { r(q).asset = OTHER; }],
    ["contract recipient", (q) => { r(q).recipient = OTHER; }],
    ["contract way back", (q) => { r(q).recovery = OTHER; }],
    ["contract claim", (q) => { r(q).claimId = "11".repeat(32); }],
    ["contract least", (q) => { r(q).minAtoms = "1"; }],
    ["contract most", (q) => { r(q).maxAtoms = "999999999"; }],
    ["receiving address", (q) => { s(q).recipientAddress = OTHER; }],
    ["deployer", (q) => { r(q).deployer = OTHER_GUEST; }],
    ["calls of another transfer", (_q, b) => { b.id = "00".repeat(32); }],
    ["chain of the calls", (_q, b) => { b.chainId = 8453; }],
    ["time of the calls", (_q, b) => { b.expiresAt! += 1; }],
    ["coin contract", (_q, b) => { b.approve.to = OTHER_ADDRESS; }],
    ["spender", (_q, b) => { b.approve.data = flip(b.approve.data, 40); }],
    ["approved amount", (_q, b) => { b.approve.data = `${b.approve.data.slice(0, -64)}${"f".repeat(64)}`; }],
    ["messenger contract", (_q, b) => { b.burn.to = OTHER_ADDRESS; }],
    ["burned amount", (_q, b) => { b.burn.data = flip(b.burn.data, 2 + 8 + 63); }],
    ["destination domain", (_q, b) => { b.burn.data = flip(b.burn.data, 2 + 8 + 127); }],
    ["mint recipient", (_q, b) => { b.burn.data = flip(b.burn.data, 2 + 8 + 130); }],
    ["burned coin", (_q, b) => { b.burn.data = flip(b.burn.data, 2 + 8 + 255); }],
    ["fee in the burn", (_q, b) => { b.burn.data = flip(b.burn.data, 2 + 8 + 383); }],
    ["hook data", (_q, b) => { b.burn.data = flip(b.burn.data, b.burn.data.length - 70); }],
    ["claim in the hook", (_q, b) => { b.burn.data = flip(b.burn.data, b.burn.data.length - 60); }],
  ];
  it.each(broken)("refuses a wrong %s", async (_name, change) => {
    const changed = structuredClone(transferOf(ACCOUNT));
    change(changed.quote, changed.burn);
    expect(await checkPersonalBurn(changed.burn, changed.quote, terms, Date.now())).not.toEqual([]);
  });

  it("keeps nothing and asks no wallet when the calls differ", async () => {
    answer = () => { return json({ ...made().burn, chainId: 1 }); };
    expect(await why(takeCalls(ACCOUNT, made().quote, ATOMS, "k"))).toBe("DIFFERS");
    expect(readKept(ACCOUNT)).toBeNull();
    expect([...setAside(ACCOUNT)]).toEqual([CHAIN_ID]);
  });
});

describe("getting the calls", () => {
  it.each([
    ["refused", () => refusal("BURN_ALREADY_ISSUED", 409)],
    ["lost", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("keeps nothing when the answer is %s: no calls, so nothing was sent", async (_name, reply) => {
    answer = reply as () => Response;
    await expect(takeCalls(ACCOUNT, made().quote, ATOMS, "k")).rejects.toThrow();
    expect(readKept(ACCOUNT)).toBeNull();
  });

  it("asks once when two tabs ask at once", async () => {
    const found = await Promise.allSettled([1, 2].map(() => takeCalls(ACCOUNT, made().quote, ATOMS, "k")));
    expect(found.filter((f) => f.status === "fulfilled")).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it("asks nothing without Web Locks or without somewhere to keep the note", async () => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    expect(await why(takeCalls(ACCOUNT, made().quote, ATOMS, "k"))).toBe("NO_LOCKS");
    installLocks();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    expect(await why(takeCalls(ACCOUNT, made().quote, ATOMS, "k"))).toBe("NOT_KEPT");
    full.mockRestore();
    expect(calls).toBe(0);
  });

  it("reads a damaged note as unreadable, and takes no calls beside it", async () => {
    localStorage.setItem(`sync.from-chain.${ACCOUNT}`, "{");
    expect(readKept(ACCOUNT)).toBe("unreadable");
    expect(await why(takeCalls(ACCOUNT, made().quote, ATOMS, "k"))).toBe("BUSY");
  });
});

describe("the approval", () => {
  it("lets exactly the amount be taken and waits for the chain", async () => {
    const wallet = await approved();
    expect(wallet.sent).toHaveLength(1);
    expect(wallet.sent[0]).toMatchObject({ kind: "approve", from: WALLET_ADDRESS, value: "0x0", to: "0x3600000000000000000000000000000000000000" });
    expect(BigInt(`0x${wallet.sent[0]!.data.slice(-64)}`)).toBe(25_000_000n);
    expect(kept()).toMatchObject({ phase: "calls", approved: true, from: WALLET_ADDRESS });
  });

  it.each([
    ["the wallet refuses", { approve: "refuses" }, "REFUSED"],
    ["the wallet fails", { approve: "throws" }, "UNREADABLE"],
    ["it is not mined yet", { mined: { approve: null, burn: null } }, "APPROVAL_WAITING"],
    ["it fails on the chain", { mined: { approve: "reverted", burn: null } }, "APPROVAL_FAILED"],
    ["on another chain", { chainId: 1 }, "WRONG_CHAIN"],
    ["on another account", { account: OTHER_ADDRESS }, "WRONG_ACCOUNT"],
    ["with too little USDC", { units: 24_999_999n }, "SHORT_USDC"],
    ["with nothing left for the fee", { native: 25_000_000n * 10n ** 12n }, "SHORT_GAS"],
    ["and the balance cannot be read", { readable: false }, "UNREADABLE"],
  ] as const)("stops when %s, and never burns", async (_name, state, expected) => {
    const wallet = walletDouble(state as never);
    await takeCalls(ACCOUNT, made().quote, ATOMS, "k");
    expect(await why(approve(wallet.provider, ACCOUNT, CHAIN_ID, WALLET_ADDRESS, fast))).toBe(expected);
    expect(kept()).toMatchObject({ phase: "calls", approved: false });
    expect(wallet.burns()).toHaveLength(0);
  });

  it("waits for one already sent instead of sending another, after a reload", async () => {
    const wallet = walletDouble({ mined: { approve: null, burn: null } });
    await takeCalls(ACCOUNT, made().quote, ATOMS, "k");
    await why(approve(wallet.provider, ACCOUNT, CHAIN_ID, WALLET_ADDRESS, fast));
    wallet.state.mined.approve = "success";
    wallet.state.allowance = 25_000_000n;
    await approve(wallet.provider, ACCOUNT, CHAIN_ID, WALLET_ADDRESS, fast);
    expect(wallet.sent).toHaveLength(1);
    expect(kept().approved).toBe(true);
  });
});

describe("the burn, asked at most once", () => {
  it("keeps the hash, and will not be asked again", async () => {
    const wallet = await approved();
    const hash = await burn(wallet.provider, ACCOUNT, CHAIN_ID);
    expect(kept()).toMatchObject({ phase: "sent", burnHash: hash });
    expect(await why(burn(wallet.provider, ACCOUNT, CHAIN_ID))).toBe("GONE");
    expect(await why(approve(wallet.provider, ACCOUNT, CHAIN_ID, WALLET_ADDRESS, fast))).toBe("GONE");
    expect(wallet.burns()).toHaveLength(1);
  });

  it("is noted as sending before the wallet is asked", async () => {
    const wallet = await approved();
    wallet.state.burn = "silent";
    void burn(wallet.provider, ACCOUNT, CHAIN_ID);
    await vi.waitFor(() => expect(wallet.burns()).toHaveLength(1));
    expect(kept().phase).toBe("sending");
  });

  it("goes back only when the wallet says it was refused", async () => {
    const wallet = await approved();
    wallet.state.burn = "refuses";
    expect(await why(burn(wallet.provider, ACCOUNT, CHAIN_ID))).toBe("REFUSED");
    expect(kept().phase).toBe("calls");
  });

  it.each(["throws", "silent"] as const)("stays not known when the wallet %s, through a reload, and cannot be dropped or sent again", async (how) => {
    const wallet = await approved();
    wallet.state.burn = how;
    void burn(wallet.provider, ACCOUNT, CHAIN_ID).catch(() => {});
    await vi.waitFor(() => expect(wallet.burns()).toHaveLength(1));
    expect(kept().phase).toBe("sending");
    wallet.state.burn = "ok";
    expect(await why(burn(wallet.provider, ACCOUNT, CHAIN_ID))).toBe("GONE");
    expect(await why(drop(ACCOUNT, CHAIN_ID))).toBe("GONE");
    expect(await why(takeCalls(ACCOUNT, made().quote, ATOMS, "k2"))).toBe("BUSY");
    expect(wallet.burns()).toHaveLength(1);
    // The hash is found again in the wallet and given.
    recordHash(ACCOUNT, CHAIN_ID, wallet.burns()[0]!.hash);
    expect(kept().phase).toBe("sent");
  });

  it("is asked once when two tabs press at once", async () => {
    const wallet = await approved();
    const found = await Promise.allSettled([burn(wallet.provider, ACCOUNT, CHAIN_ID), burn(wallet.provider, ACCOUNT, CHAIN_ID)]);
    expect(found.filter((f) => f.status === "fulfilled")).toHaveLength(1);
    expect(wallet.burns()).toHaveLength(1);
  });

  it.each([
    ["the chain was switched after the approval", { chainId: 8453 }, "WRONG_CHAIN"],
    ["the account was switched", { account: OTHER_ADDRESS }, "WRONG_ACCOUNT"],
    ["the money is gone", { units: 0n }, "SHORT_USDC"],
    ["the approval was taken back", { allowance: 0n }, "NOT_APPROVED"],
  ] as const)("is not asked when %s", async (_name, state, expected) => {
    const wallet = await approved();
    Object.assign(wallet.state, state);
    expect(await why(burn(wallet.provider, ACCOUNT, CHAIN_ID))).toBe(expected);
    expect(wallet.burns()).toHaveLength(0);
    expect(kept().phase).toBe("calls");
  });

  it("is not asked once the time has run out", async () => {
    const wallet = await approved();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    expect(await why(burn(wallet.provider, ACCOUNT, CHAIN_ID))).toBe("DIFFERS");
    expect(wallet.burns()).toHaveLength(0);
  });

  it("is not asked for another account's record", async () => {
    const wallet = await approved();
    expect(await why(burn(wallet.provider, OTHER, CHAIN_ID))).toBe("GONE");
  });

  it("is not asked after the calls were shown for another wallet", async () => {
    const wallet = await approved();
    await showByHand(ACCOUNT, CHAIN_ID);
    expect(await why(burn(wallet.provider, ACCOUNT, CHAIN_ID))).toBe("GONE");
    expect(await why(drop(ACCOUNT, CHAIN_ID))).toBe("GONE");
  });

  it("may be sent again only when the wallet's receipt says it failed", async () => {
    const wallet = await approved();
    wallet.state.mined.burn = null;
    await burn(wallet.provider, ACCOUNT, CHAIN_ID);
    expect(await failedOnChain(wallet.provider, ACCOUNT, CHAIN_ID)).toBe(false);
    wallet.state.mined.burn = "success";
    expect(await failedOnChain(wallet.provider, ACCOUNT, CHAIN_ID)).toBe(false);
    wallet.state.mined.burn = "reverted";
    expect(await failedOnChain(wallet.provider, ACCOUNT, CHAIN_ID)).toBe(true);
    expect(kept()).toMatchObject({ phase: "calls", burnHash: null });
  });
});

describe("letting go", () => {
  it("lets one that may have been sent go only after its time", async () => {
    const wallet = await approved();
    wallet.state.burn = "throws";
    await burn(wallet.provider, ACCOUNT, CHAIN_ID).catch(() => {});
    const expiresAt = kept().quote.expiresAt!;
    expect(await why(letGo(ACCOUNT, CHAIN_ID, expiresAt))).toBe("BUSY");
    expect(kept().phase).toBe("sending");
    await letGo(ACCOUNT, CHAIN_ID, expiresAt, expiresAt * 1000);
    expect(readKept(ACCOUNT)).toBeNull();
    expect(setAside(ACCOUNT).has(CHAIN_ID)).toBe(true);
  });

  it("forgets one that was never sent, and one seen to its end", async () => {
    await takeCalls(ACCOUNT, made().quote, ATOMS, "k");
    await drop(ACCOUNT, CHAIN_ID);
    expect(readKept(ACCOUNT)).toBeNull();
    await takeCalls(ACCOUNT, transferOf(ACCOUNT, { id: "ee".repeat(32) }).quote, ATOMS, "k2").catch(() => {});
    await finish(ACCOUNT, "ee".repeat(32));
    expect(readKept(ACCOUNT)).toBeNull();
  });
});

describe("the wallet itself", () => {
  it("is found by its own announcement, once", () => {
    const double = walletDouble();
    const remove = double.install();
    const seen: string[][] = [];
    const stop = discoverWallets((w) => seen.push(w.map((x) => x.name)));
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    expect(seen).toEqual([["Test double wallet"]]);
    stop(); remove();
  });

  it("switches to the pinned chain, adding it only where it is unknown, with the values pinned here", async () => {
    const known = walletDouble({ chainId: 1 });
    await switchToArc(known.provider);
    expect([known.state.chainId, known.asked.includes("wallet_addEthereumChain")]).toEqual([5042002, false]);
    const fresh = walletDouble({ chainId: 1, knowsArc: false });
    await switchToArc(fresh.provider);
    expect(fresh.state.chainId).toBe(5042002);
    expect(ARC_PARAMS).toMatchObject({ chainId: "0x4cef52", rpcUrls: ["https://rpc.testnet.arc.io"] });
    const no = walletDouble({ chainId: 1, change: "refuses" });
    await expect(switchToArc(no.provider)).rejects.toMatchObject({ code: 4001 });
    expect(no.asked).not.toContain("wallet_addEthereumChain");
  });

  it("counts the fee beside the amount, one balance being both", async () => {
    const funds = await readFunds(walletDouble({ units: 25_000_000n, native: 25n * 10n ** 18n + 10n ** 16n }).provider, WALLET_ADDRESS);
    expect(shortOf(funds, 25_000_000n)).toBeNull();
    expect(shortOf({ ...funds, native: 25n * 10n ** 18n }, 25_000_000n)).toBe("gas");
    expect(shortOf(funds, 25_000_001n)).toBe("usdc");
  });
});

describe("the other chains", () => {
  it("are pinned in the browser exactly as the server pins them", () => {
    expect(CHAINS.map((c) => c.domain).sort()).toEqual(EVM_CHAINS.map((c) => c.domain).sort());
    for (const c of EVM_CHAINS) {
      expect(chainByDomain(c.domain)).toMatchObject({
        chainId: c.chainId, pair: `${c.slug}:stellar-testnet`, usdc: c.usdc.toLowerCase(), rpcUrl: c.rpcUrls[0], explorer: c.explorer,
        tokenMessenger: c.tokenMessenger.toLowerCase(), messageTransmitter: c.messageTransmitter.toLowerCase(), gas: c.gas,
      });
    }
  });

  it("asks only for gas where the gas coin is not the money", () => {
    const funds = { units: 5_000_000n, native: 10n ** 15n, fee: 10n ** 14n, allowance: 0n };
    expect(shortOf(funds, 5_000_000n, chainByDomain(6)!)).toBeNull();
    expect(shortOf({ ...funds, native: 0n }, 5_000_000n, chainByDomain(6)!)).toBe("gas");
    expect(shortOf(funds, 5_000_000n)).toBe("gas");
  });
});
