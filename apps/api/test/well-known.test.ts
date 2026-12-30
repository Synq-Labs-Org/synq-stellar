/** LOCAL_UNIT. Invented identifiers, used here only; no phone or store has read these files. */
import fastify from "fastify";
import { describe, expect, it } from "vitest";
import { associationFiles, wellKnown } from "../src/well-known.ts";

const APPLE = "ABCDE12345.example.sync.test";
const PRINT = Array.from({ length: 32 }, () => "AB").join(":");
const PATHS = ["/.well-known/apple-app-site-association", "/.well-known/assetlinks.json"];

const serve = async (env: Record<string, string>) => {
  const app = fastify();
  wellKnown(app, env);
  const replies = await Promise.all(PATHS.map((url) => app.inject({ url })));
  await app.close();
  return replies;
};

describe("association files", () => {
  it("do not exist until app identifiers are configured", async () => {
    for (const env of [{}, { APPLE_APP_IDS: "", ANDROID_APPS: " , " }] as Record<string, string>[]) {
      expect((await serve(env)).map((r) => r.statusCode)).toEqual([404, 404]);
    }
  });

  it("serve one platform without the other", async () => {
    expect((await serve({ APPLE_APP_IDS: APPLE })).map((r) => r.statusCode)).toEqual([200, 404]);
    expect((await serve({ ANDROID_APPS: `example.sync.test=${PRINT}` })).map((r) => r.statusCode)).toEqual([404, 200]);
  });

  it("name exactly what was configured, as JSON with no redirect", async () => {
    const other = PRINT.replaceAll("AB", "CD");
    const [apple, android] = await serve({ APPLE_APP_IDS: APPLE, ANDROID_APPS: `example.sync.test=${PRINT}, example.sync.test=${other}` });
    expect([apple!.headers["content-type"], android!.headers["content-type"]]).toEqual(["application/json; charset=utf-8", "application/json; charset=utf-8"]);
    expect(apple!.json()).toMatchObject({ webcredentials: { apps: [APPLE] }, applinks: { details: [{ appIDs: [APPLE] }] } });
    expect(apple!.json().applinks.details[0].components.every((c: { "/": string }) => c["/"] === "/")).toBe(true);
    expect(android!.json()).toEqual([expect.objectContaining({ target: { namespace: "android_app", package_name: "example.sync.test", sha256_cert_fingerprints: [PRINT, other] } })]);
  });

  it.each([
    [{ APPLE_APP_IDS: "*" }], [{ APPLE_APP_IDS: "example.sync.test" }], [{ APPLE_APP_IDS: `${APPLE},ABCDE12345.*` }],
    [{ ANDROID_APPS: "example.sync.test" }], [{ ANDROID_APPS: `*=${PRINT}` }], [{ ANDROID_APPS: `example.sync.test=${PRINT.slice(3)}` }],
    [{ ANDROID_APPS: `example.sync.test=${PRINT}=x` }],
  ])("refuse to start on %o", (env) => {
    expect(() => associationFiles(env)).toThrow();
  });
});
