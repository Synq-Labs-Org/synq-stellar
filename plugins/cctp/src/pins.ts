/** Route identity check. Anything unexpected, including a read that fails, disables the route. */
import { readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { createPublicClient, http, keccak256 } from "viem";
import { ARC, EVM_PINS, STELLAR, WASM_PINS } from "./config.ts";
import type { Hex } from "./hook.ts";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export interface EvmReader {
  chainId(): Promise<number>;
  code(address: Hex): Promise<Hex | undefined>;
  storage(address: Hex, slot: Hex): Promise<Hex | undefined>;
}

export function createEvmReader(rpcUrl: string = ARC.rpcUrl): EvmReader {
  const client = createPublicClient({ transport: http(rpcUrl) });
  return {
    chainId: () => client.getChainId(),
    code: (address) => client.getCode({ address }),
    storage: (address, slot) => client.getStorageAt({ address, slot }),
  };
}

export interface RouteStatus { enabled: boolean; failures: string[] }

export async function checkRoute(evm: EvmReader, stellar: ChainClient): Promise<RouteStatus> {
  const failures: string[] = [];
  const check = async (name: string, test: () => Promise<boolean>) => {
    try { if (!(await test())) failures.push(name); } catch { failures.push(`${name}:unreadable`); }
  };
  await check("chainId", async () => (await evm.chainId()) === ARC.chainId);
  for (const pin of EVM_PINS) {
    await check(pin.name, async () => keccak256((await evm.code(pin.address))!) === pin.codeHash);
    if (!pin.implementation) continue;
    await check(`${pin.name}.implementation`, async () => {
      const slot = (await evm.storage(pin.address, IMPLEMENTATION_SLOT))!;
      const implementation = `0x${slot.slice(-40)}` as Hex;
      return implementation.toLowerCase() === pin.implementation.toLowerCase()
        && keccak256((await evm.code(implementation))!) === pin.implementationCodeHash;
    });
  }
  for (const pin of WASM_PINS) {
    await check(pin.name, async () => (await readContractIdentity(stellar, pin.address)).wasmHash === pin.wasmHash);
  }
  await check("usdcAsset", async () => (await readContractIdentity(stellar, STELLAR.usdc)).asset === STELLAR.usdcAsset);
  return { enabled: failures.length === 0, failures };
}
