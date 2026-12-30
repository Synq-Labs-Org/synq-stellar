/** Route identity check. Anything unexpected, including a read that fails, disables the route it was checked for. */
import { readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { createPublicClient, http, keccak256 } from "viem";
import { EVM_CHAINS, type EvmChain } from "./chains.ts";
import { ARC, STELLAR, WASM_PINS } from "./config.ts";
import type { Hex } from "./hook.ts";

export interface EvmReader {
  chainId(): Promise<number>;
  code(address: Hex): Promise<Hex | undefined>;
  storage(address: Hex, slot: Hex): Promise<Hex | undefined>;
}

export function createEvmReader(rpcUrl: string = ARC.rpcUrl): EvmReader {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 10_000 }) });
  return {
    chainId: () => client.getChainId(),
    code: (address) => client.getCode({ address }),
    storage: (address, slot) => client.getStorageAt({ address, slot }),
  };
}

export interface RouteStatus { enabled: boolean; failures: string[] }

/** One node's view of one chain against its pins. `name` marks the failures of a second node. */
export async function checkChainPins(chain: EvmChain, evm: EvmReader, name = ""): Promise<string[]> {
  const failures: string[] = [];
  const check = async (what: string, test: () => Promise<boolean>) => {
    try { if (!(await test())) failures.push(`${name}${what}`); } catch { failures.push(`${name}${what}:unreadable`); }
  };
  await check("chainId", async () => (await evm.chainId()) === chain.chainId);
  for (const pin of chain.pins) {
    await check(pin.name, async () => keccak256((await evm.code(pin.address))!) === pin.codeHash);
    await check(`${pin.name}.implementation`, async () => {
      const slot = (await evm.storage(pin.address, pin.slot))!;
      const implementation = `0x${slot.slice(-40)}` as Hex;
      return implementation.toLowerCase() === pin.implementation.toLowerCase()
        && keccak256((await evm.code(implementation))!) === pin.implementationCodeHash;
    });
  }
  return failures;
}

async function checkStellarPins(stellar: ChainClient): Promise<string[]> {
  const failures: string[] = [];
  const check = async (name: string, test: () => Promise<boolean>) => {
    try { if (!(await test())) failures.push(name); } catch { failures.push(`${name}:unreadable`); }
  };
  for (const pin of WASM_PINS) {
    await check(pin.name, async () => (await readContractIdentity(stellar, pin.address)).wasmHash === pin.wasmHash);
  }
  await check("usdcAsset", async () => (await readContractIdentity(stellar, STELLAR.usdc)).asset === STELLAR.usdcAsset);
  return failures;
}

export async function checkRoute(evm: EvmReader, stellar: ChainClient, chain: EvmChain = ARC): Promise<RouteStatus> {
  const failures = [...await checkChainPins(chain, evm), ...await checkStellarPins(stellar)];
  return { enabled: failures.length === 0, failures };
}

export interface RouteChecks {
  /** Whether both nodes of this chain, and Stellar, showed the pinned code lately. */
  open(domain: number): Promise<boolean>;
  status(domain: number): Promise<RouteStatus>;
}

/** Each chain is judged alone. An answer is kept briefly: a check is some twenty reads on two chains. */
export function createRouteChecks(options: {
  stellar: ChainClient; reader?: (rpcUrl: string) => EvmReader; cacheMs?: number; now?: () => number;
}): RouteChecks {
  const reader = options.reader ?? createEvmReader;
  const now = options.now ?? Date.now;
  const kept = new Map<number, { at: number; status: Promise<RouteStatus> }>();
  async function read(chain: EvmChain): Promise<RouteStatus> {
    const [first, second, here] = await Promise.all([
      checkChainPins(chain, reader(chain.rpcUrls[0])), checkChainPins(chain, reader(chain.rpcUrls[1]), "second."), checkStellarPins(options.stellar),
    ]);
    const failures = [...first, ...second, ...here];
    return { enabled: failures.length === 0, failures };
  }
  const status = (domain: number): Promise<RouteStatus> => {
    const chain = EVM_CHAINS.find((c) => c.domain === domain);
    if (!chain) return Promise.resolve({ enabled: false, failures: ["chain"] });
    const found = kept.get(domain);
    // A refusal is asked again sooner: a node that was briefly away should not close a route for long.
    if (found && now() - found.at < (options.cacheMs ?? 60_000)) return found.status;
    const next = read(chain);
    kept.set(domain, { at: now(), status: next });
    void next.then((r) => { if (!r.enabled) kept.set(domain, { at: now() - (options.cacheMs ?? 60_000) + 10_000, status: next }); }, () => kept.delete(domain));
    return next;
  };
  return { status, open: async (domain) => (await status(domain)).enabled };
}
