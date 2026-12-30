import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { PATH, vectors } from "./vectors.ts";

it("the committed vectors are what the model produces", () => {
  expect(JSON.parse(readFileSync(PATH, "utf8"))).toEqual(vectors());
}, 120_000);
