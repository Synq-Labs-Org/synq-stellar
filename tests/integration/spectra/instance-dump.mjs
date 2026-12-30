// Prints code hash and instance storage (admin, registry wiring, market parameters) of contracts on testnet.
// Usage: node instance-dump.mjs <path to @stellar/stellar-sdk> name=C... ...
const [sdkPath, ...pairs] = process.argv.slice(2);
const { Contract, rpc, scValToNative } = await import(sdkPath);
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const show = (v) => (typeof v === "bigint" ? v.toString() : Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v);
for (const pair of pairs) {
  const [name, id] = pair.split("=");
  const entry = (await server.getLedgerEntries(new Contract(id).getFootprint())).entries[0];
  const { executable, storage } = entry.val.contractData.val.instance;
  const items = (storage ?? []).map((e) => [JSON.stringify(scValToNative(e.key), (_k, v) => show(v)), scValToNative(e.val)]);
  console.log(JSON.stringify({ name, id, wasmHash: Buffer.from(executable.wasmHash.toXdr()).toString("hex"), storage: Object.fromEntries(items) }, (_k, v) => show(v)));
}
