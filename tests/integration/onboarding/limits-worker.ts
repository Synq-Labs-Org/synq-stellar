/** TEST ONLY. The real email sign-in service in a process of its own, asked over IPC to do things all at once. */
import { emailKeys } from "../../../packages/identity/src/index.ts";
import { createSessions } from "../../../packages/identity/src/sessions.ts";
import { createPool } from "../../../packages/ledger/src/index.ts";
import { emailSignInPort } from "../../../apps/api/src/sign-in/email/service.ts";
import type { EmailLimits } from "../../../apps/api/src/sign-in/email/limits.ts";
import type { Browser } from "../../../apps/api/src/ports.ts";

export interface Init {
  readonly databaseUrl: string;
  readonly keys: { EMAIL_LOOKUP_KEY: string; EMAIL_KEYS: string };
  readonly limits: Partial<EmailLimits>;
  readonly registrationsPerIpPerDay: number;
}
export type Call =
  | { readonly op: "start"; readonly browser: Browser; readonly email: string }
  | { readonly op: "resend"; readonly browser: Browser; readonly challengeId: string }
  | { readonly op: "verify"; readonly browser: Browser; readonly challengeId: string; readonly code: string };
/** `ok`, or the refusal's code. Anything that is not a refusal keeps its message, so a fault cannot pass as a limit. */
export interface Answer { readonly result: string; readonly challengeId?: string }

process.once("message", (init: Init) => {
  const pool = createPool(init.databaseUrl);
  const port = emailSignInPort({
    pool, keys: emailKeys(init.keys)!, networkId: "a".repeat(64), limits: init.limits,
    registrationsPerIpPerDay: init.registrationsPerIpPerDay, sessions: createSessions(pool, { ttlSeconds: 3600, now: Date.now }),
    view: async () => { throw new Error("not asked here"); },
  });
  const run = async (call: Call): Promise<Answer> => {
    try {
      if (call.op === "start") return { result: "ok", challengeId: (await port.start(call.browser, null, { purpose: "SIGN_IN", email: call.email })).challengeId };
      if (call.op === "resend") await port.resend(call.browser, null, call.challengeId);
      else await port.verify(call.browser, null, { challengeId: call.challengeId, code: call.code });
      return { result: "ok" };
    } catch (error) {
      const code = (error as { code?: string }).code;
      return { result: code && /^[A-Z_]+$/.test(code) ? code : `FAULT ${String(error)}` };
    }
  };
  process.on("message", async (calls: Call[] | "stop") => {
    if (calls === "stop") return void pool.end().then(() => process.disconnect());
    process.send!({ pid: process.pid, answers: await Promise.all(calls.map(run)) });
  });
  // Connected before it says so, so that the processes start a round together.
  void pool.query("SELECT 1").then(() => process.send!("ready"));
});
