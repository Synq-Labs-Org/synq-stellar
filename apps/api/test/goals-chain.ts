/**
 * TEST ONLY: LOCAL_UNIT. A goal contract's books laid over a fixture chain: enough of `create`, `give`,
 * `give_from_vault`, `take_back` and `cancel` for the server to prepare, send and read them. It runs no contract code.
 */
import { Address, scValToNative, SorobanDataBuilder, xdr } from "../../../packages/identity/test/sdk.ts";
import { type ChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import type { GoalChain } from "../../../packages/goals/src/index.ts";
import { fixtureContract, type LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";

export const GOAL_CONTRACT = fixtureContract("goal-vault");

interface Held { state: "OPEN" | "PAID" | "CANCELLED"; raised: bigint; fullAt: bigint; creator: string; token: string; target: bigint; deadline: bigint }

const i128 = (n: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: n >> 64n, lo: n & ((1n << 64n) - 1n) }));
const address = (a: string) => Address.fromString(a).toScVal();
const call = (contract: string, fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args })),
  subInvocations: sub,
});

export class GoalBooks {
  readonly goals = new Map<string, Held>();
  private readonly gave = new Map<string, bigint>();
  /** What the server simulated and sent: the id each `create` will have. */
  nextId = "";
  readonly cannotReceive = new Set<string>();
  /** While set, the node does not yet show any transaction: a send stays unanswered. */
  hidden = false;
  /** While set, every goal call about to be sent needs this entry woken first. */
  asleep: xdr.LedgerKey | null = null;
  /** The goal calls handed to the network, by name. */
  readonly sends: string[] = [];
  private ledger = 1000;

  private readonly chain: LocalChain;
  constructor(chain: LocalChain) { this.chain = chain; }

  given(id: string, member: string): bigint { return this.gave.get(`${id}:${member}`) ?? 0n; }
  set(id: string, member: string, atoms: bigint): void {
    const goal = this.goals.get(id)!;
    goal.raised += atoms - this.given(id, member);
    this.gave.set(`${id}:${member}`, atoms);
  }
  private now() { return Math.floor(Date.now() / 1000) + this.chain.offsetSeconds; }

  reads(): GoalChain {
    return {
      goal: async (id) => {
        const found = this.goals.get(id);
        return found ? { state: found.state, raised: found.raised, fullAt: found.fullAt, ledger: (this.ledger += 1) } : null;
      },
      given: async (id, member) => this.given(id, member),
      contractExists: async () => true,
      canReceive: async (_token, a) => !this.cannotReceive.has(a),
      verifyCode: async () => {},
      now: async () => this.now(),
    };
  }

  private apply(fn: string, args: xdr.ScVal[]) {
    if (fn === "create") {
      const t = scValToNative(args[0]!) as { creator: string; token: string; target: bigint; deadline: bigint };
      this.goals.set(this.nextId, { state: "OPEN", raised: 0n, fullAt: 0n, creator: t.creator, token: t.token, target: t.target, deadline: t.deadline });
      return;
    }
    const byMember = fn !== "cancel";
    const id = Buffer.from(scValToNative(args[byMember ? 1 : 0]!) as Uint8Array).toString("hex");
    const goal = this.goals.get(id)!;
    if (fn === "cancel") { goal.state = "CANCELLED"; return; }
    const member = String(scValToNative(args[0]!));
    const amount = BigInt(scValToNative(args[2]!) as bigint);
    this.set(id, member, this.given(id, member) + (fn === "take_back" ? -amount : amount));
    if (goal.raised === goal.target) goal.fullAt = BigInt(this.now());
  }

  /** The authorization the contract would ask for. */
  private auth(fn: string, args: xdr.ScVal[]): { signer: string; sub: xdr.SorobanAuthorizedInvocation[] } {
    if (fn === "create") return { signer: (scValToNative(args[0]!) as { creator: string }).creator, sub: [] };
    if (fn === "cancel") return { signer: this.goals.get(Buffer.from(scValToNative(args[0]!) as Uint8Array).toString("hex"))!.creator, sub: [] };
    const signer = String(scValToNative(args[0]!));
    if (fn === "take_back") return { signer, sub: [] };
    const goal = this.goals.get(Buffer.from(scValToNative(args[1]!) as Uint8Array).toString("hex"))!;
    const taken = call(goal.token, "transfer", [address(signer), address(GOAL_CONTRACT), i128(BigInt(scValToNative(args[2]!) as bigint))]);
    if (fn === "give") return { signer, sub: [taken] };
    const vault = String(scValToNative(args[3]!));
    return { signer, sub: [call(vault, "redeem_in_kind", [args[0]!, args[4]!, args[5]!, args[6]!, xdr.ScVal.scvVec([]), args[7]!]), taken] };
  }

  over(inner: ChainClient): ChainClient {
    const goalCall = (tx: unknown) => {
      const operation = (tx as { operations: readonly unknown[] }).operations[0] as { func?: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
      if (operation.func?.type !== "hostFunctionTypeInvokeContract") return null;
      const invoke = operation.func.invokeContract;
      return Address.fromScAddress(invoke.contractAddress).toString() === GOAL_CONTRACT
        ? { fn: invoke.functionName.toString(), args: invoke.args, auth: operation.auth ?? [] } : null;
    };
    return { ...inner, rpc: async () => {
      const server = await inner.rpc();
      return { ...server,
        simulateTransaction: (async (...params: Parameters<typeof server.simulateTransaction>) => {
          const goal = goalCall(params[0]);
          if (!goal) return server.simulateTransaction(...params);
          const mode = params[2];
          let auth = goal.auth;
          if (mode === "record") {
            const { signer, sub } = this.auth(goal.fn, goal.args);
            auth = [new xdr.SorobanAuthorizationEntry({
              credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
                address: Address.fromString(signer).toScAddress(), nonce: BigInt((this.ledger += 1)), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
              })),
              rootInvocation: call(GOAL_CONTRACT, goal.fn, goal.args, sub),
            })];
          }
          return {
            _parsed: true, id: "FIXTURE", latestLedger: (await server.getLatestLedger()).sequence, events: [], minResourceFee: "5000",
            transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth, retval: xdr.ScVal.scvVoid() },
            ...(this.asleep && mode !== "record" ? { restorePreamble: { minResourceFee: "5000", transactionData: new SorobanDataBuilder().setReadWrite([this.asleep]) } } : {}),
          } as unknown as Awaited<ReturnType<typeof server.simulateTransaction>>;
        }) as RpcPort["simulateTransaction"],
        sendTransaction: (async (tx: Parameters<typeof server.sendTransaction>[0]) => {
          const goal = goalCall(tx);
          const hash = Buffer.from((tx as { hash(): Uint8Array }).hash()).toString("hex");
          if (goal) this.sends.push(goal.fn);
          try {
            return await server.sendTransaction(tx);
          } finally {
            if (goal && this.chain.included.has(hash)) this.apply(goal.fn, goal.args);
          }
        }) as RpcPort["sendTransaction"],
        getTransaction: (async (hash: string) => {
          const found = await server.getTransaction(hash);
          return this.hidden ? { ...found, status: "NOT_FOUND" } as typeof found : found;
        }) as RpcPort["getTransaction"],
      };
    } };
  }
}
