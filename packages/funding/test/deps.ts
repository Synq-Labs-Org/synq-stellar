/** tests/ is not a workspace package, so its third-party imports resolve through this one. */
export { Address, Keypair, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
export { keccak256, serializeSignature } from "viem";
export { generatePrivateKey, privateKeyToAccount, sign } from "viem/accounts";
