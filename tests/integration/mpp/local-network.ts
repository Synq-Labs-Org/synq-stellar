/**
 * A local Stellar network (stellar/quickstart, real stellar-core and RPC) for LOCAL_UPSTREAM tests. Start it with
 *   docker run -d --name sync-mpp-local -p 127.0.0.1:57800:8000 -e NETWORK_PASSPHRASE="Test SDF Network ; September 2015" \
 *     stellar/quickstart:testing --local --enable core,rpc,horizon
 * It reuses the testnet passphrase because the SDK knows only testnet and pubnet; it is reachable on loopback only.
 * SDK 0.7.1 refuses a plain-http RPC URL, so a throwaway TLS proxy sits in front of it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Asset, Keypair, Operation, createChain, CHANNEL_WASM_HASH, type Chain } from "../../../plugins/mpp/src/index.ts";

const UPSTREAM = process.env.MPP_LOCAL_STELLAR ?? "http://127.0.0.1:57800";

export async function localUp(): Promise<boolean> {
  return fetch(`${UPSTREAM}/rpc`, {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}',
    signal: AbortSignal.timeout(3000),
  }).then(async (r) => ((await r.json()) as { result?: { status?: string } }).result?.status === "healthy", () => false);
}

async function tlsProxy(): Promise<{ url: string; close(): void }> {
  const dir = mkdtempSync(`${tmpdir()}/mpp-tls-`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-keyout", `${dir}/key.pem`, "-out", `${dir}/cert.pem`], { stdio: "ignore" });
  const server = createServer({ key: readFileSync(`${dir}/key.pem`), cert: readFileSync(`${dir}/cert.pem`) }, (req, res) => {
    const upstream = httpRequest(`${UPSTREAM}/rpc`, { method: req.method, headers: { "content-type": "application/json" } }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    upstream.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  rmSync(dir, { recursive: true, force: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // this test process only, loopback self-signed proxy
  return { url: `https://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

export interface LocalWorld {
  chain: Chain;
  rpcUrl: string;
  token: string;
  issuer: Keypair;
  account(mint?: bigint): Promise<Keypair>;
  close(): void;
}

export async function localWorld(): Promise<LocalWorld> {
  const proxy = await tlsProxy();
  const chain = createChain(proxy.url);
  const friend = async () => {
    const kp = Keypair.random();
    for (let i = 0; ; i++) {
      const r = await fetch(`${UPSTREAM}/friendbot?addr=${kp.publicKey()}`);
      if (r.ok) return kp;
      if (i > 30) throw new Error(`friendbot ${r.status}`);
      await new Promise((s) => setTimeout(s, 1000));
    }
  };
  const issuer = await friend();
  const asset = new Asset("USDCTEST", issuer.publicKey()); // a local fixture asset, not Circle USDC
  const sac = await chain.submit(issuer, Operation.createStellarAssetContract({ asset }));
  const { Address } = await import("../../../plugins/mpp/src/index.ts");
  const token = Address.fromScVal(sac.returnValue!).toString();

  const wasm = readFileSync(fileURLToPath(new URL("./fixtures/channel.wasm", import.meta.url)));
  if (createHash("sha256").update(wasm).digest("hex") !== CHANNEL_WASM_HASH) throw new Error("channel.wasm hash differs");
  await chain.uploadWasm(issuer, wasm);

  return {
    chain, rpcUrl: proxy.url, token, issuer, close: () => proxy.close(),
    async account(mint = 0n) {
      const kp = await friend();
      await classic(chain, kp, Operation.changeTrust({ asset }));
      if (mint > 0n) await classic(chain, issuer, Operation.payment({ destination: kp.publicKey(), asset, amount: `${mint / 10_000_000n}` }));
      return kp;
    },
  };
}

/** A classic operation: no simulation step. */
export async function classic(chain: Chain, signer: Keypair, operation: ReturnType<typeof Operation.payment>): Promise<string> {
  const { TransactionBuilder } = await import("../../../plugins/mpp/src/index.ts");
  const account = await chain.server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, { fee: "10000", networkPassphrase: "Test SDF Network ; September 2015" })
    .addOperation(operation).setTimeout(60).build();
  tx.sign(signer);
  const sent = await chain.server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`classic op ${sent.status}`);
  await chain.wait(sent.hash);
  return sent.hash;
}
