import { describe, expect, it, vi } from "vitest";
import { ApiFailure } from "../../src/lib/api.ts";
import { withPasskeySignIn } from "../../src/lib/private/session.ts";
import type { Api } from "../../src/lib/private/types.ts";

const refused = () => new ApiFailure("CONFIRMATION_REQUIRED", 403);

describe("a sign-in by emailed code", () => {
  it("is made a passkey sign-in once, and the refused calls are made again", async () => {
    let strong = false;
    const api = vi.fn(async (name: string) => { if (!strong) throw refused(); return name; }) as unknown as Api;
    const signIn = vi.fn(async () => { strong = true; });
    const wrapped = withPasskeySignIn(api, signIn);
    await expect(Promise.all([wrapped("privateRelay"), wrapped("putPrivateReceivingKey")])).resolves.toEqual(["privateRelay", "putPrivateReceivingKey"]);
    expect(signIn).toHaveBeenCalledTimes(1);
  });

  it("is left alone for other refusals and other calls, and gives up after one sign-in", async () => {
    const signIn = vi.fn(async () => {});
    const always = withPasskeySignIn((async () => { throw refused(); }) as unknown as Api, signIn);
    await expect(always("account")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(signIn).not.toHaveBeenCalled();
    await expect(always("privateRelay")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(signIn).toHaveBeenCalledTimes(1);
  });
});
