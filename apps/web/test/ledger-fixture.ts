/**
 * LOCAL_UNIT: what the browser's own node is made to answer. Signing asks it for the current ledger; a test says which.
 * The default sits 24 ledgers before the fixtures' signatures end. Nothing here reads a network.
 */
import { vi } from "vitest";
import * as chain from "../src/lib/chain-read.ts";

export const LEDGER = 1000;
export const nodeAt = (ledger: number = LEDGER) => vi.spyOn(chain, "currentLedger").mockResolvedValue(ledger);
export const nodeSilent = () => vi.spyOn(chain, "currentLedger").mockRejectedValue(new chain.NoAnswer());
