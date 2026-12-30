/** tests/ is not a workspace package, so its third-party imports resolve through one that is. */
export { Account, Address, Keypair, nativeToScVal, SorobanDataBuilder, StrKey, xdr, type Transaction } from "../../../packages/identity/test/sdk.ts";
export { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
