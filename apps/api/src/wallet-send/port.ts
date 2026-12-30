import type { CreateWalletSendRequest, SubmitWalletSendRequest, WalletSendDto, WalletSpendable } from "@sync-stellar/schemas";

/** Each method takes the signed-in member first and answers only about their own wallets and payments. */
export interface WalletSendPort {
  spendable(userId: string, walletId: string): Promise<WalletSpendable>;
  create(userId: string, key: string, input: CreateWalletSendRequest): Promise<WalletSendDto>;
  get(userId: string, id: string): Promise<WalletSendDto>;
  submit(userId: string, id: string, input: SubmitWalletSendRequest): Promise<WalletSendDto>;
  cancel(userId: string, id: string): Promise<WalletSendDto>;
}
