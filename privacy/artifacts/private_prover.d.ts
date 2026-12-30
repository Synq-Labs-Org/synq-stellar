/* tslint:disable */
/* eslint-disable */

export class Prover {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Takes the bytes of `transact.pk`. Check them against the manifest's
     * SHA-256 first: the points are not checked again here.
     */
    constructor(proving_key: Uint8Array | number[]);
    /**
     * Makes a proof for one spend and checks it before handing it back.
     */
    spend(input: any): any;
}

export function derive(input: any): any;

export function leaf(asset: number, amount: string, oc: string): string;

/**
 * The nullifier of a note that holds money.
 */
export function nullifier(nk: string, rho: string, position: any): string;

export function oc(owner: string, rho: string): string;

export function path(leaves: any, position: any): any;

export function root(leaves: any): string;

/**
 * Checks a proof against `transact.vk.json` (its bytes) and all eight public
 * inputs. Anything malformed is simply not a proof.
 */
export function verify(verifying_key: Uint8Array | number[], proof: any, inputs: any): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_prover_free: (a: number, b: number) => void;
    readonly derive: (a: number, b: any) => void;
    readonly leaf: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly nullifier: (a: number, b: number, c: number, d: number, e: number, f: any) => void;
    readonly oc: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly path: (a: number, b: any, c: any) => void;
    readonly prover_new: (a: number, b: number, c: number) => void;
    readonly prover_spend: (a: number, b: number, c: any) => void;
    readonly root: (a: number, b: any) => void;
    readonly verify: (a: number, b: number, c: number, d: any, e: any) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export4: (a: number) => void;
    readonly __wbindgen_export5: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export6: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
