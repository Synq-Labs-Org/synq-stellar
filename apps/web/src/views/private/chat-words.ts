/** A message ready in a chat's box, for the person to read and send themselves. Read once. */
const key = (chatId: string) => `sync.chatReady.${chatId}`;
const ASK = "Can you turn on private money in Sync? Open Wallet, then Private.";

export function keepChatWords(chatId: string, words: string = ASK): void {
  try { sessionStorage.setItem(key(chatId), words); } catch { /* the box starts empty */ }
}
export function chatWords(chatId: string): string {
  try { return sessionStorage.getItem(key(chatId)) ?? ""; } catch { return ""; }
}
export function dropChatWords(chatId: string): void {
  try { sessionStorage.removeItem(key(chatId)); } catch { /* nothing kept */ }
}
