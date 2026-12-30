import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TRANSITIONS } from "../../chain-stellar/src/states.ts";
import { FIELD_NAMES } from "../../mandate/src/preferences.ts";
import {
  atomsSchema, openApiDocument, PREFERENCE_FIELDS, proposeAssetTermsRequestSchema, routes, submitSignatureRequestSchema, transactionSchema, TRANSACTION_STATES, txStatePayload, txStatePayloadSchema, type RouteDef,
} from "../src/index.ts";

describe("contract", () => {
  it("lists the same transaction states and preference fields as the services", () => {
    expect([...TRANSACTION_STATES].sort()).toEqual(Object.keys(TRANSITIONS).sort());
    expect([...PREFERENCE_FIELDS].sort()).toEqual([...FIELD_NAMES].sort());
  });

  it("takes written terms in any script, and refuses hidden control and text-direction characters in them", () => {
    const said = (termsText: string) => proposeAssetTermsRequestSchema.shape.termsText.safeParse(termsText).success;
    for (const good of ["We keep flights money.\n\tUntil May.", "\u0646\u062d\u062a\u0641\u0638", "\u0928\u0915\u0926"]) expect(said(good)).toBe(true);
    for (const bad of ["pay \u202e001", "a\u0000b", "a\u0007b", "a\u2066b"]) expect(said(bad)).toBe(false);
  });

  it("takes amounts only as canonical atom strings", () => {
    expect(atomsSchema.safeParse("10000000").success).toBe(true);
    for (const bad of [10, "01", "1.5", "-1", "1e7", "", (1n << 127n).toString()]) expect(atomsSchema.safeParse(bad).success).toBe(false);
  });

  it("cannot express a pending transaction as confirmed", () => {
    const hash = "a".repeat(64);
    expect(transactionSchema.safeParse({ finality: "CONFIRMED", state: "SUBMITTED", txHash: hash, ledger: 1 }).success).toBe(false);
    expect(transactionSchema.safeParse({ finality: "CONFIRMED", state: "UNKNOWN", txHash: hash, ledger: 1 }).success).toBe(false);
    expect(transactionSchema.safeParse({ finality: "PENDING", state: "CONFIRMED", txHash: hash }).success).toBe(false);
  });

  it("defines a TX_STATE payload that only a confirmed transaction can make look confirmed", () => {
    const executionId = "33333333-3333-4333-8333-333333333333", hash = "a".repeat(64);
    const pending = txStatePayload(executionId, { finality: "PENDING", state: "SUBMITTED", txHash: null });
    expect(pending).toEqual({ executionId, transaction: null, txHash: null, state: "SUBMITTED", finality: "PENDING", ledger: null });
    const confirmed = txStatePayload(executionId, { finality: "CONFIRMED", state: "CONFIRMED", txHash: hash, ledger: 7 });
    expect(transactionSchema.parse(confirmed)).toEqual({ finality: "CONFIRMED", state: "CONFIRMED", txHash: hash, ledger: 7 });
    for (const bad of [{ ...confirmed, state: "SUBMITTED" }, { ...confirmed, transaction: null }, { ...pending, finality: "CONFIRMED" }]) {
      expect(txStatePayloadSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("has no request field for a contract, function, XDR, recipient or token", () => {
    const names = new Set<string>();
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "properties") for (const name of Object.keys(value as object)) names.add(name.toLowerCase());
        walk(value);
      }
    };
    // The one exception: a private spend or open exit names whom it pays. The owner's proof or signature is over that name,
    // so whoever carries the request cannot change it, and the pool refuses it if they do.
    const bound = new Set(["/v1/private/relay", "/v1/private/swap"]);
    // The other: a transfer to another chain names the address it pays. The member's passkey signs the burn that names
    // it, and the browser checks it in those bytes; every other forbidden name stays forbidden there.
    const out = "/v1/departures";
    for (const [path, operations] of Object.entries(openApiDocument().paths as Record<string, object>)) {
      if (bound.has(path) || path === out) continue;
      for (const operation of Object.values(operations)) walk((operation as { requestBody?: unknown }).requestBody);
    }
    for (const forbidden of ["xdr", "contract", "function", "to", "recipient", "destination", "token", "userid", "actor", "invocation"]) {
      expect(names.has(forbidden), forbidden).toBe(false);
    }
    expect(submitSignatureRequestSchema.safeParse({ credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a", xdr: "AAAA" }).success).toBe(false);
    names.clear();
    walk((openApiDocument().paths as Record<string, { post: { requestBody: unknown } }>)[out]!.post.requestBody);
    for (const forbidden of ["xdr", "contract", "function", "to", "destination", "token", "userid", "actor", "invocation"]) {
      expect(names.has(forbidden), `${out} ${forbidden}`).toBe(false);
    }
    for (const path of bound) {
      names.clear();
      walk((openApiDocument().paths as Record<string, { post: { requestBody: unknown } }>)[path]!.post.requestBody);
      for (const forbidden of ["xdr", "contract", "function", "destination", "token", "userid", "actor", "invocation"]) {
        expect(names.has(forbidden), `${path} ${forbidden}`).toBe(false);
      }
    }
  });

  it("documents every route, and the committed document is current", () => {
    const paths = openApiDocument().paths as Record<string, Record<string, unknown>>;
    expect(Object.values(paths).flatMap((p) => Object.keys(p))).toHaveLength(Object.values(routes as Record<string, RouteDef>).length);
    expect(JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"))).toEqual(JSON.parse(JSON.stringify(openApiDocument())));
  });
});
