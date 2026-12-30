// Node smoke test of the built prover: derive, hash, prove, verify, refuse.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const at = (name) => new URL(`../artifacts/${name}`, import.meta.url);
const manifest = JSON.parse(readFileSync(at("manifest.json")));
for (const [name, { sha256 }] of Object.entries(manifest.files)) {
  assert.equal(createHash("sha256").update(readFileSync(at(name))).digest("hex"), sha256, name);
}
const w = await import(at("private_prover.js"));
w.initSync({ module: readFileSync(at("private_prover_bg.wasm")) });

const hex = (n) => randomBytes(n).toString("hex");
const field = () => "00" + hex(31);
const secrets = { nk64: hex(64), spend64: hex(64), exitPk: hex(32) };
const me = w.derive(secrets);
assert.match(me.owner, /^[0-9a-f]{64}$/);

const rho = field();
const leaves = [field(), w.leaf(1, "1000", w.oc(me.owner, rho)), field()];
const root = w.root(leaves);
const spend = {
  ...secrets,
  asset: 1,
  inputs: [{ amount: "1000", rho, position: 1, path: w.path(leaves, 1) }, null],
  outputs: [
    { amount: "600", oc: w.oc(me.owner, field()) },
    { amount: "150", oc: w.oc(me.owner, field()) },
  ],
  pubOut: "250",
  pubAsset: 1,
  root,
  ext: field(),
};
let t = performance.now();
const prover = new w.Prover(readFileSync(at("transact.pk")));
console.log(`key loaded in ${((performance.now() - t) / 1000).toFixed(2)} s`);
t = performance.now();
const { proof, inputs } = prover.spend(spend);
console.log(`proof made and checked in ${((performance.now() - t) / 1000).toFixed(2)} s`);

assert.equal(inputs.length, 7);
assert.equal(inputs[0], root);
assert.equal(inputs[1], w.nullifier(me.nk, rho, 1));
assert.equal(inputs[3], w.leaf(1, "600", spend.outputs[0].oc));
assert.equal(BigInt("0x" + inputs[5]), 250n);

const vk = readFileSync(at("transact.vk.json"));
assert.equal(w.verify(vk, proof, [...inputs, spend.ext]), true);
assert.equal(w.verify(vk, proof, [...inputs, field()]), false, "another ext");

// Each proof uses fresh randomness.
const again = prover.spend(spend);
assert.notEqual(again.proof.a, proof.a);
assert.notEqual(again.inputs[2], inputs[2], "each dummy is new");

for (const [why, bad] of [
  ["sum", { pubOut: "251" }],
  ["root", { root: field() }],
  ["asset", { pubAsset: 2 }],
  ["spending key", { spend64: hex(64) }],
  ["field", { ext: "ff".repeat(32) }],
  ["amount", { pubOut: "-1" }],
]) {
  assert.throws(() => prover.spend({ ...spend, ...bad }), Error, why);
}
console.log(`prover memory ${(w.initSync().memory.buffer.byteLength / 1e6).toFixed(0)} MB`);
console.log("smoke test passed");
