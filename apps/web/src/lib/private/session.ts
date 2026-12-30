/**
 * A sign-in by emailed code may look at private money and move nothing: the server answers CONFIRMATION_REQUIRED. The
 * person then signs in with their passkey, once, and the refused call is made again with what it was made with.
 */
import { ApiFailure } from "../api.ts";
import type { Api } from "./types.ts";

export function withPasskeySignIn(api: Api, signIn: () => Promise<void>): Api {
  let under: Promise<void> | null = null;
  return (async (name, options) => {
    try {
      return await api(name, options);
    } catch (error) {
      if (!/private/i.test(name) || !(error instanceof ApiFailure) || error.code !== "CONFIRMATION_REQUIRED") throw error;
      under ??= signIn().finally(() => { under = null; });
      await under;
      return api(name, options);
    }
  }) as Api;
}
