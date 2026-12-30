// Read-only helper for tests/fork_budget.rs: prints one testnet ledger entry, or the latest ledger.
// Usage: node fetch.mjs ledger | node fetch.mjs <LedgerKey XDR, hex>
const URL = process.env.FORK_RPC_URL ?? "https://soroban-testnet.stellar.org";

async function rpc(method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const body = await response.json();
      if (body.error) throw new Error(body.error.message);
      return body.result;
    } catch (error) {
      if (attempt >= 8) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

const hex = (b64) => Buffer.from(b64, "base64").toString("hex");
const argument = process.argv[2];
if (argument === "ledger") {
  const r = await rpc("getLatestLedger");
  console.log(`${r.sequence} ${r.closeTime} ${r.protocolVersion}`);
} else {
  const r = await rpc("getLedgerEntries", { keys: [Buffer.from(argument, "hex").toString("base64")] });
  const e = r.entries?.[0];
  console.log(e ? `${hex(e.xdr)} ${e.lastModifiedLedgerSeq} ${e.liveUntilLedgerSeq ?? "-"}` : "-");
}
