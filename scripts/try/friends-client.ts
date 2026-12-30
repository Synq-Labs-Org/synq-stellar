/**
 * How one test friend (or, in a rehearsal, a stand-in) uses the API: a software passkey (EMULATOR), a session, and the
 * flows that need a signature. Everything goes through the real routes.
 */
import { createHash, createPrivateKey } from "node:crypto";
import { SoftwareAuthenticator } from "../../packages/identity/test/software-authenticator.ts";
import { API, ORIGIN, saveState, type Friend, type State } from "./friends-env.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are read as they come
export type Body = any;
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
/** A stable UUID for a label: the same message or payment asked for twice is one. */
export function idFor(label: string): string {
  const h = createHash("sha256").update(`sync-stellar/try-friends/${label}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

type Keys = Map<string, { key: ReturnType<typeof createPrivateKey>; counter: number }>;
export const keysOf = (device: SoftwareAuthenticator) => (device as unknown as { keys: Keys }).keys;

async function call(cookie: string | null, method: "GET" | "POST", path: string, body?: unknown, key?: string) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": key ?? crypto.randomUUID(), "content-type": "application/json" }),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    signal: AbortSignal.timeout(180_000),
  });
  const answer = await response.json() as Body;
  if (!response.ok) {
    throw new ApiError(response.status, answer.error?.code ?? "UNKNOWN", `${method} ${path}: ${response.status} ${answer.error?.code} ${answer.error?.field ?? ""}`);
  }
  return { body: answer, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? null };
}

export class Actor {
  private cookie: string | null = null;
  private readonly device = new SoftwareAuthenticator(ORIGIN);
  readonly friend: Friend;
  private readonly state: State;
  private readonly save: () => void;
  /** `save` keeps the state; a rehearsal's stand-in keeps its own apart. */
  constructor(friend: Friend, state: State, save: () => void = () => saveState(state)) {
    this.friend = friend;
    this.state = state;
    this.save = save;
    keysOf(this.device).set(friend.passkey, { key: createPrivateKey({ key: friend.privateJwk, format: "jwk" }), counter: friend.counter });
  }

  /** A new passkey and member. `save` must keep what is returned before anything else is done with it. */
  static async register(displayName: string): Promise<Friend> {
    const device = new SoftwareAuthenticator(ORIGIN);
    const { body: challenge } = await call(null, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName });
    const attestation = device.register(challenge.publicKey);
    const { body } = await call(null, "POST", "/v1/auth/verify", { challengeId: challenge.challengeId, credential: { type: "REGISTRATION", ...attestation } });
    return {
      userId: body.user.id, username: "", passkey: attestation.credentialId, counter: 1, account: "",
      privateJwk: keysOf(device).get(attestation.credentialId)!.key.export({ format: "jwk" }) as Record<string, unknown>,
    };
  }

  /** Signs with a counter above every earlier one, and keeps it. */
  sign(challenge: string) {
    const entry = keysOf(this.device).get(this.friend.passkey)!;
    entry.counter = Math.max(Math.floor(Date.now() / 1000), entry.counter + 1);
    this.friend.counter = entry.counter + 1;
    this.save();
    return this.device.get(this.friend.passkey, challenge);
  }

  private async login(): Promise<void> {
    const { body: challenge } = await call(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
    const assertion = this.sign(challenge.publicKey.challenge);
    this.cookie = (await call(null, "POST", "/v1/auth/verify", { challengeId: challenge.challengeId, credential: { type: "ASSERTION", ...assertion } })).cookie;
  }

  private async send(method: "GET" | "POST", path: string, body?: unknown, key?: string): Promise<Body> {
    if (!this.cookie) await this.login();
    try {
      return (await call(this.cookie, method, path, body, key)).body;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
      await this.login();
      return (await call(this.cookie, method, path, body, key)).body;
    }
  }
  get = (path: string): Promise<Body> => this.send("GET", path);
  post = (path: string, body: unknown = {}, key?: string): Promise<Body> => this.send("POST", path, body, key);

  /** One message per label, however often this runs. */
  async say(path: string, label: string, text: string): Promise<void> {
    if (this.state.done[`said:${label}`]) return;
    await this.post(path, { text }, idFor(`message/${this.friend.userId}/${label}`));
    this.state.done[`said:${label}`] = new Date().toISOString();
    this.save();
  }

  /** Whether a signed call of this label still waits for its answer. */
  pending(label: string): boolean {
    return !!this.state.calls[label];
  }

  /**
   * Prepares, signs and submits a group call, and returns its hash. The signature is kept before it is submitted: a call
   * without an answer is asked about with the same signature, which the server looks up and never sends twice.
   */
  async signed(label: string, path: string, body: unknown = {}): Promise<string> {
    if (this.state.done[label]) return this.state.done[label];
    let pending = this.state.calls[label];
    if (!pending) {
      const op = await this.post(path, body);
      pending = this.state.calls[label] = { operationId: op.operationId, assertion: this.sign(op.signingPayload), expiresAt: op.expiresAt };
      this.save();
    }
    let result: Body;
    try {
      result = await this.post(`/v1/operations/${pending.operationId}/signature`, pending.assertion);
    } catch (error) {
      // Once the approval has expired nothing new can be sent with it; the caller reads the chain before asking again.
      if (error instanceof ApiError && Date.parse(pending.expiresAt) < Date.now()) delete this.state.calls[label];
      this.save();
      throw error;
    }
    const { finality, txHash } = result.transaction as { finality: string; txHash: string };
    console.log(`  ${label}: ${finality} ${txHash}`);
    if (finality === "FAILED") delete this.state.calls[label];
    if (finality !== "CONFIRMED") {
      this.save();
      throw new Error(`${label} ${txHash} is ${finality}: it is looked up before anything else is sent`);
    }
    delete this.state.calls[label];
    this.state.done[label] = txHash;
    this.save();
    return txHash;
  }

  async account(): Promise<string> {
    for (let i = 0; i < 20; i++) {
      const deployed = await this.post("/v1/account/deployment");
      if (deployed.smartAccount) return deployed.smartAccount as string;
      if (deployed.transaction?.finality === "FAILED") throw new Error(`account creation failed: ${deployed.transaction.txHash}`);
      await new Promise((r) => setTimeout(r, 3000));
    }
    throw new Error("the account is not confirmed yet; run again");
  }

  /** Takes one payment from wherever it is to its end. Every step is the server's to repeat safely. */
  async finishPayment(intentId: string): Promise<Body> {
    const path = `/v1/payment-intents/${intentId}`;
    for (let i = 0; i < 40; i++) {
      const payment = await this.get(path);
      if (["CONFIRMED", "FAILED", "EXPIRED", "CANCELLED"].includes(payment.state)) return payment;
      if (payment.state === "DRAFT") await this.post(`${path}/quote`);
      else if (payment.state === "QUOTED" || payment.state === "AWAITING_SIGNATURE") {
        const asked = await this.post(`${path}/signing-payload`);
        const signatures = asked.signers.map((s: Body) => {
          const { credentialId, clientDataJSON, authenticatorData, signature } = this.sign(s.publicKey.challenge);
          return { address: s.address, passkey: { credentialId, clientDataJSON, authenticatorData, signature } };
        });
        await this.post(`${path}/authorizations`, { signatures });
      } else if (payment.state === "SIGNED") await this.post(`${path}/submit`);
      else await new Promise((r) => setTimeout(r, 3000));
    }
    throw new Error(`payment ${intentId} has no answer yet`);
  }

  /**
   * Pays a contact from the friend's own account, once per label. A new attempt is made only after the server says the
   * earlier one is over without having paid.
   */
  async pay(label: string, personId: string, asset: "USDC" | "XLM", amount: bigint): Promise<string> {
    if (this.state.done[label]) return this.state.done[label];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const created = await this.post("/v1/payment-intents", {
        kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId }, asset, amountAtoms: String(amount),
        feeMode: "XLM", maxFeeAtoms: "40000000",
      }, idFor(`payment/${this.friend.userId}/${label}/${attempt}`));
      const end = await this.finishPayment(created.id);
      console.log(`  ${label}: ${end.state} ${end.txHash ?? end.reason ?? ""}`);
      if (end.state === "CONFIRMED") {
        const hash = (end.txHash ?? end.id) as string;
        this.state.done[label] = hash;
        this.save();
        return hash;
      }
      if (!end.closed) throw new Error(`${label}: ${end.state} and not closed; it is looked at again before anything new`);
    }
    throw new Error(`${label}: three attempts ended without paying`);
  }
}
