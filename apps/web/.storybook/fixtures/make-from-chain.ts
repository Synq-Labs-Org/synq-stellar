/**
 * Writes from-chain.json: a transfer from another chain built with the server's own builders, so that the screen's real
 * checks run in the book. Run: npx tsx apps/web/.storybook/fixtures/make-from-chain.ts
 */
import { writeFileSync } from "node:fs";
import { someContract, transferOf } from "../../test/chain-double.ts";

const now = Date.parse("2026-12-28T12:00:00.000Z");
const account = someContract(7);
const made = transferOf(account, { expiresAt: now / 1000 + 23 * 3600 });
const other = someContract(9);
writeFileSync(new URL("from-chain.json", import.meta.url), `${JSON.stringify({ now, account, other, ...made }, null, 2)}\n`);
