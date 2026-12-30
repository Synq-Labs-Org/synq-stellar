/**
 * EXAMPLE DATA for the browser preview only: a member's own money. Every name, amount, address and transaction is made
 * up. The signing payload was computed once from made-up calls (test/payment-fixtures.ts) and the contracts "pinned"
 * below exist only here, so that the review screen's own check can be seen. It opens nothing anywhere.
 */
import { remember } from "../../src/lib/asked.ts";
import { setExample } from "../../src/lib/example.ts";
import { setPaymentPins } from "../../src/lib/pins.ts";
import { ASSET_IDS } from "../../src/lib/requests.ts";
import { Account, Asset, Networks, Operation, TransactionBuilder } from "../../../../packages/identity/test/sdk.ts";
import { HASH, TX, contract, json } from "../helpers.ts";

const made = {"pins":{"router":"CB2MSVQEAQ2CP4F64HIOC272KOX5KN7XG2WQA46EZRHBZSZ2QK25ZQEI","factory":"CAWF4E3HZKXR3Z6Z6Q25IBWYKPEKHLFLPME7URSTCVKJAOYWJQV7KBT2","feeRecipient":"GAVM3LNRJGJIEZH3TTTRUPKOJ22DSYFUKSROZ432YGQQYUECZZ4CQUSR"},"payment":{"id":"282bcbc3f0a34a8a4ac6f00c276fcf66cf3757a3332e83d92208e5079af46922","kind":"PAYMENT","activatesAccount":false,"state":"QUOTED","reason":null,"source":{"type":"ACCOUNT","address":"CDRRVNSDYRHXUDWIES2Z2EMU2YG2YM2CADMELZQ5FUUJ3KQPBB7KJ6NR"},"payee":{"type":"PERSON","address":"CDG6JBJXZIWCQCCP6VQIE3IOMOELPRL2KFEXU3FVN44XFCPFF72BXTJ6","personId":"99999999-1111-4111-8111-999999999999","groupId":null,"name":"Ravi Example"},"asset":"USDC","amountAtoms":"50000000","feeMode":"USDC","maxFeeAtoms":"10000000","fee":{"asset":"USDC","atoms":"25000"},"expiresAt":"2026-12-23T12:02:00.000Z","createdAt":"2026-12-23T12:00:00.000Z","txHash":null,"closed":false,"next":["SIGN","CANCEL"]},"payload":{"paymentId":"282bcbc3f0a34a8a4ac6f00c276fcf66cf3757a3332e83d92208e5079af46922","intentHash":"abababababababababababababababababababababababababababababababab","networkPassphrase":"Test SDF Network ; September 2015","expiresAt":"2026-12-23T12:02:00.000Z","expiresLedger":1024,"ledger":1000,"shown":{"signed":{"action":"pay","payer":"CDRRVNSDYRHXUDWIES2Z2EMU2YG2YM2CADMELZQ5FUUJ3KQPBB7KJ6NR","tokenContract":"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA","recipient":"CDG6JBJXZIWCQCCP6VQIE3IOMOELPRL2KFEXU3FVN44XFCPFF72BXTJ6","amountAtoms":"50000000","feeTokenContract":"CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA","feeAtoms":"25000","expiresLedger":"1024","intentId":"282bcbc3f0a34a8a4ac6f00c276fcf66cf3757a3332e83d92208e5079af46922"},"notSigned":{"quoteExpiresAt":"1798027320"}},"signers":[{"type":"PASSKEY","address":"CDRRVNSDYRHXUDWIES2Z2EMU2YG2YM2CADMELZQ5FUUJ3KQPBB7KJ6NR","contexts":3,"credentialId":"4mW29WRgGh_o3EJ4XNGKhovYAT61iZVg55JIdnpoPms","unsignedEntry":"AAAAAQAAAAHjGrZDxE96DsgktZ0RlNYNrDNCANhF5h0tKJ2qDwh+pAAAAAAAAAAHAAAEAAAAAAEAAAAAAAAAAXTJVgQENCfwvuHQ4Wv6U6/VN/c2rQBzxMxOHMs6grXcAAAAA3BheQAAAAAFAAAAEgAAAAHjGrZDxE96DsgktZ0RlNYNrDNCANhF5h0tKJ2qDwh+pAAAABIAAAABUEXNXsBymnaP1a0CUFhS308Cjc6DDlrFIgm6SEg7LwEAAAASAAAAAc3khTfKLCgIT/Vggm0OY4i3xXpRSXpstW85conlL/QbAAAACgAAAAAAAAAAAAAAAAL68IAAAAARAAAAAQAAAAQAAAAPAAAABmFtb3VudAAAAAAACgAAAAAAAAAAAAAAAAAAYagAAAAPAAAADmV4cGlyZXNfbGVkZ2VyAAAAAAADAAAEAAAAAA8AAAACaWQAAAAAAA0AAAAgKCvLw/CjSopKxvAMJ2/PZs83V6MzLoPZIgjlB5r0aSIAAAAPAAAABXRva2VuAAAAAAAAEgAAAAFQRc1ewHKado/VrQJQWFLfTwKNzoMOWsUiCbpISDsvAQAAAAIAAAAAAAAAAVBFzV7Acpp2j9WtAlBYUt9PAo3Ogw5axSIJukhIOy8BAAAACHRyYW5zZmVyAAAAAwAAABIAAAAB4xq2Q8RPeg7IJLWdEZTWDawzQgDYReYdLSidqg8IfqQAAAASAAAAAc3khTfKLCgIT/Vggm0OY4i3xXpRSXpstW85conlL/QbAAAACgAAAAAAAAAAAAAAAAL68IAAAAAAAAAAAAAAAAFQRc1ewHKado/VrQJQWFLfTwKNzoMOWsUiCbpISDsvAQAAAAh0cmFuc2ZlcgAAAAMAAAASAAAAAeMatkPET3oOyCS1nRGU1g2sM0IA2EXmHS0onaoPCH6kAAAAEgAAAAAAAAAAKs2tsUmSgmT7nOcaPU5OtDlgtFSi7PN6waEMUILOeCgAAAAKAAAAAAAAAAAAAAAAAABhqAAAAAA=","contextRuleIds":[0,0,0],"newAccount":null,"expiresAt":"2026-12-23T12:02:00.000Z","publicKey":{"rpId":"localhost","challenge":"IIBbXfSr30NpKg7d6UaoW6hMgtLsZbfr-OBBS27SCIs","allowCredentials":[{"type":"public-key","id":"4mW29WRgGh_o3EJ4XNGKhovYAT61iZVg55JIdnpoPms"}]}}]},"asked":{"kind":"PAYMENT","asset":"USDC","atoms":"50000000","feeMode":"USDC","maxFeeAtoms":"10000000","wallet":null,"personId":"99999999-1111-4111-8111-999999999999"}};

const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const later = new Date(Date.now() + 480_000).toISOString();
/** Mei of the example people, so that cards name a contact. */
const PERSON = "cccccccc-1111-4111-8111-cccccccccccc";
const ACCOUNT = made.payment.source.address;
const WALLET = `G${"A".repeat(55)}`;
const REQUEST = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const payment = { ...made.payment, expiresAt: later, createdAt: at(1) };
const request = (n: string, over: object = {}) => ({
  id: `${n.repeat(8)}-1111-4111-8111-${n.repeat(12)}`, direction: "INCOMING", personId: PERSON, assetId: ASSET_IDS.USDC, amountAtoms: "125000000",
  note: "Your share of dinner, and the taxi back to the flat", createdAt: at(30), expiresAt: at(-6000), state: "open", ending: null, attention: null,
  intentId: null, payments: [], ...over,
});
const requests = [request("a"), request("d", { state: "paying", intentId: HASH, direction: "OUTGOING" }), request("e", { state: "paid", note: null })];
const receipt = {
  id: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb", direction: "RECEIVED", personId: PERSON, assetId: ASSET_IDS.XLM, amountAtoms: "170141183460469231731687303715884105727",
  ownAddress: ACCOUNT, toAddress: null, fee: null, txHash: TX, ledger: 6397600, confirmedAt: at(90), requestId: REQUEST, intentId: null,
};

/** `?ws` opens a payment from a linked wallet, built as the server would: nothing in it is signed. */
const walletSendId = "ab".repeat(32);
const SENDER = "GCX47465Z2S2V32NIJX7BGWYOAGVR25URYDU3U6F6LPZKWLCJ2G77T7H";
const walletSend = () => {
  const now = Math.floor(Date.now() / 1000);
  const unsignedXdr = new TransactionBuilder(new Account(SENDER, "4"), { fee: "10000", networkPassphrase: Networks.TESTNET, timebounds: { minTime: now, maxTime: now + 240 } })
    .addOperation(Operation.payment({ destination: SENDER, asset: Asset.native(), amount: "1.5000000" })).build().toXdr();
  return { id: walletSendId, state: "BUILT", reason: null, source: SENDER, destination: SENDER, personId: null, asset: "XLM", amountAtoms: "15000000",
    operation: "PAYMENT", maxFeeStroops: "10000", chargedStroops: null, expiresAt: new Date((now + 240) * 1000).toISOString(), txHash: TX, unsignedXdr, mayStillLand: true };
};

const swapId = "cd".repeat(32);
const swap = (state: string, over: object = {}) => ({
  id: swapId, state, reason: null, account: ACCOUNT, contract: contract("B"), pool: contract("C"), sell: "XLM", buy: "USDC",
  amountAtoms: "100000000", quotedOutputAtoms: "11350000", minOutputAtoms: "11300000", maxOutputAtoms: "11600000", slippageBps: 50,
  fee: { asset: "XLM", atoms: "7900000" }, feeRecipient: SENDER, totalLeaving: [{ asset: "XLM", atoms: "107900000" }],
  price: { quoted: { num: "11350000", den: "100000000" }, reflector: { num: "114", den: "1000" }, chainlink: { num: "1141", den: "10000" } },
  expiresAt: later, createdAt: at(1), receivedAtoms: null, txHash: null, closed: false, next: ["SIGN", "CANCEL"], ...over,
});

export const ownMoneyReplies: [RegExp, () => Response][] = [
  [/\/wallet-sends\/[0-9a-f]+$/, () => json(walletSend())],
  [/\/swap-availability$/, () => json({ status: "ENABLED", reason: null, pool: contract("C"), contract: contract("B"), feeRecipient: SENDER })],
  [/\/asset-swaps$/, () => json({ swaps: [swap("CONFIRMED", { id: "ef".repeat(32), closed: true, next: [], txHash: TX, receivedAtoms: "11340000", createdAt: at(1600) })] })],
  [/\/asset-swaps\/[0-9a-f]+$/, () => json(swap("QUOTED"))],
  [/\/me\/balances$/, () => json({ networkId: HASH, account: { address: ACCOUNT, deployed: false, balances: [{ asset: "XLM", atoms: "1000000000" }, { asset: "USDC", atoms: new URLSearchParams(location.search).has("usual") ? "2505000000" : "170141183460469231731687303715884105727" }] },
    wallets: [{ walletId: "77777777-1111-4111-8111-777777777777", address: WALLET, balances: null }] })],
  [/\/me\/receive$/, () => json({ status: "NOT_DEPLOYED", address: ACCOUNT, reason: null, networkId: HASH, assets: ["XLM", "USDC"] })],
  [/\/me\/activation$/, () => json({ status: "GRANTED", grant: { source: "TESTNET_BUDGET", maxFeeStroops: "2500000", expiresAt: later }, payWithFirstPayment: true })],
  [/\/me\/wallets$/, () => json({ networkId: HASH, account: null, linked: [{ id: "77777777-1111-4111-8111-777777777777", address: WALLET, status: "VERIFIED", method: "SEP53_MESSAGE", capabilities: ["FUNDING_SOURCE"], verifiedAt: at(600) }] })],
  [/payment-intents\/[0-9a-f]+\/signing-payload$/, () => json({ ...made.payload, expiresAt: later, signers: made.payload.signers.map((s) => ({ ...s, expiresAt: later })) })],
  [new RegExp(`payment-intents/${TX}$`), () => json({ ...payment, id: TX, state: "CONFIRMED", closed: true, next: [], txHash: TX })],
  [new RegExp(`payment-intents/${HASH}$`), () => json({ ...payment, id: HASH, state: "UNKNOWN", next: [], payee: { ...payment.payee, address: WALLET, name: "Mei Example" } })],
  [/payment-intents\/[0-9a-f]+$/, () => json(payment)],
  [/payment-intents$/, () => json({ payments: [{ ...payment, id: HASH, state: "UNKNOWN", next: [], payee: { ...payment.payee, address: WALLET, name: "Mei Example" } }, { ...payment, id: TX, state: "CONFIRMED", closed: true, next: [], txHash: TX }] })],
  [/payment-requests$/, () => json({ requests })],
  [/payment-requests\/[^/]+$/, () => json(requests[0])],
  [/\/receipts$/, () => json({ receipts: [receipt, {
    ...receipt, id: "cccccccc-1111-4111-8111-cccccccccccc", direction: "SENT", assetId: ASSET_IDS[payment.asset as "USDC"], amountAtoms: payment.amountAtoms,
    ownAddress: payment.source.address, toAddress: payment.payee.address, fee: { assetId: ASSET_IDS[payment.fee!.asset as "USDC"], atoms: payment.fee!.atoms },
    requestId: null, intentId: TX,
  }] })],
  [/\/receipts\/[^/]+$/, () => json(receipt)],
  [/payment-notices$/, () => json({ notices: [{ id: receipt.id, kind: "PAID", requestId: REQUEST, personId: PERSON, createdAt: at(5), read: false }], unread: 1 })],
  [/chats\/[^/]+\/cards$/, () => json({ cursor: "1", cards: [{ id: REQUEST, seq: "1", afterSeq: "1", kind: "REQUEST", createdAt: at(30), request: requests[0], receipt: null, intentId: null }] })],
];

setExample(true);
setPaymentPins(made.pins);
/** As if this tab had started the example payment. Called after the preview has cleared the browser's storage. */
export const prepareOwnMoney = (): void => {
  remember(made.payment.id, made.asked as Parameters<typeof remember>[1]);
  if (new URLSearchParams(location.search).has("ws")) {
    sessionStorage.setItem("sync.walletSend", JSON.stringify({ id: walletSendId, expected: { source: SENDER, destination: SENDER, asset: "XLM", atoms: "15000000", createAccount: false } }));
  }
};
