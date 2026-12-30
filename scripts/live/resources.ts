/**
 * The live scripts' view of chain-stellar's local estimate (packages/chain-stellar/src/estimate.ts): the same checks,
 * with the local host run as the estimator and a longer wait for it.
 */
import { localProcessEstimator, type Estimator } from "../../packages/chain-stellar/src/index.ts";

export {
  buildTransaction, checkAuth, declare, hostFunction, invocation, prepare, readLimits,
  type Build, type Built, type Call, type Declared, type Estimate, type EstimateRequest, type Estimator, type Limits, type Signer, type Usage,
} from "../../packages/chain-stellar/src/index.ts";

/** contracts/tests/fork/estimate.rs, built with `cargo build --release -p sync-tests --features fork --example estimate`. */
export const localHostEstimator = (binary: string): Estimator => localProcessEstimator(binary, { timeoutMs: 600_000, onStderr: (text) => console.error(text) });
