/** Signing in by email code or outside wallet, the ways a member signs in, and their sessions. Browser-safe. */
import { z } from "zod";
import { base64UrlSchema, isPlainLine, timestampSchema, uuidSchema } from "./common.ts";
import { challengeResponseSchema, emptySchema, okSchema, sessionResponseSchema } from "./dto.ts";
import { inviteTokenSchema, profileSchema, usernameInputSchema } from "./people.ts";
import { linkChallengeSchema, linkMethodSchema, linkVerifyRequestSchema } from "./wallets.ts";
import type { RouteDef } from "./routes.ts";

/** What a fresh proof may be used for, once. */
export const STEP_ACTIONS = ["LINK_EMAIL", "CHANGE_EMAIL", "LINK_WALLET", "REMOVE_METHOD", "FIRST_PASSKEY", "BUSINESS_ROLES", "BUSINESS_RECEIVING", "CLOSE_ACCOUNT", "PRIVATE_MEMBER"] as const;
/**
 * `target`: the new email address, the wallet address or the method's id as typed or shown; empty for FIRST_PASSKEY;
 * for BUSINESS_ROLES `<businessId>:<personId>:<sortedRolesCommaSeparated>`; for BUSINESS_RECEIVING `<businessId>:<kind>:<address>`;
 * for PRIVATE_MEMBER `<groupId>:<address>`.
 */
const step = z.strictObject({ action: z.enum(STEP_ACTIONS), target: z.string().max(254) });
export type StepRequest = z.infer<typeof step>;
export type StepAction = StepRequest["action"];

/** Canonical target string for BUSINESS_ROLES: business id, person id, and sorted unique roles. */
export function businessRolesStepTarget(businessId: string, personId: string, roles: readonly string[]): string {
  return `${businessId.toLowerCase()}:${personId.toLowerCase()}:${[...new Set(roles)].sort().join(",")}`;
}
/** Canonical target string for BUSINESS_RECEIVING: business id, receiving kind, and full address. */
export function businessReceivingStepTarget(businessId: string, kind: "CLASSIC_G" | "CONTRACT_C", address: string): string {
  return `${businessId.toLowerCase()}:${kind}:${address}`;
}

/** The server decides which addresses are supported; this only bounds what it looks at. */
const email = z.string().min(3).max(254);
const address = z.string().regex(/^G[A-Z2-7]{55}$/);
const passphrase = z.string().min(1).max(100);

/** SIGN_IN opens the member's account, or makes one. LINK, CHANGE and STEP_UP need a session. */
export const emailStartRequestSchema = z.discriminatedUnion("purpose", [
  z.strictObject({ purpose: z.literal("SIGN_IN"), email }),
  z.strictObject({ purpose: z.literal("LINK"), email }),
  z.strictObject({ purpose: z.literal("CHANGE"), email }),
  /** The code goes to the member's own verified address. */
  z.strictObject({ purpose: z.literal("STEP_UP"), step }),
]);
/** The same whether or not the address is known here. */
export const emailStartedSchema = z.object({ challengeId: uuidSchema, expiresInSeconds: z.number().int(), resendAfterSeconds: z.number().int() });
export const emailResendRequestSchema = z.strictObject({ challengeId: uuidSchema });
export const emailVerifyRequestSchema = z.strictObject({ challengeId: uuidSchema, code: z.string().regex(/^[0-9]{6}$/) });

export const walletLoginChallengeRequestSchema = z.discriminatedUnion("purpose", [
  z.strictObject({ purpose: z.literal("SIGN_IN"), address, method: linkMethodSchema, networkPassphrase: passphrase }),
  z.strictObject({ purpose: z.literal("LINK"), address, method: linkMethodSchema, networkPassphrase: passphrase }),
  z.strictObject({ purpose: z.literal("STEP_UP"), address, method: linkMethodSchema, networkPassphrase: passphrase, step }),
]);

export const loginMethodsSchema = z.object({
  /** The address with most of it hidden. */
  email: z.object({ id: uuidSchema, masked: z.string(), verifiedAt: timestampSchema }).nullable(),
  wallets: z.array(z.object({ id: uuidSchema, address, verifiedAt: timestampSchema })),
  /** Passkeys that can sign in now. */
  passkeys: z.number().int().nonnegative(),
  /** What must confirm a change: with a passkey or wallet, one of those; otherwise a code sent to the current email. */
  confirmWith: z.array(z.enum(["PASSKEY", "WALLET", "EMAIL"])),
  /** Whether this session's sign-in still counts as the confirmation for a first passkey. Sent only when the list is read. */
  firstPasskeyReady: z.boolean().optional(),
  /** The code this session asked for to confirm a change could not be emailed. Sent only when the list is read, and only then. */
  stepUpCodeFailed: z.boolean().optional(),
});
/** What a verified code or wallet signature did. */
export const signInResultSchema = z.discriminatedUnion("result", [
  z.object({ result: z.literal("SIGNED_IN"), session: sessionResponseSchema }),
  z.object({ result: z.literal("LINKED"), methods: loginMethodsSchema }),
  z.object({ result: z.literal("CONFIRMED") }),
]);

export const stepUpVerifyRequestSchema = z.strictObject({
  challengeId: uuidSchema,
  credential: z.strictObject({
    type: z.literal("ASSERTION"), credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, authenticatorData: base64UrlSchema, signature: base64UrlSchema,
  }),
});

/** Done once, by a member who has no username yet. An invite's contact request is sent only now, with a name on it. */
export const completeProfileRequestSchema = z.strictObject({
  username: usernameInputSchema, displayName: z.string().trim().min(1).max(60).refine(isPlainLine, "control characters"), invite: inviteTokenSchema.optional(),
});
export const sessionListSchema = z.object({
  sessions: z.array(z.object({
    id: uuidSchema, method: z.enum(["PASSKEY", "EMAIL", "WALLET"]), platform: z.string().nullable(), createdAt: timestampSchema, expiresAt: timestampSchema, current: z.boolean(),
  })),
});
/** Which ways in are switched on here. Asking also gives the browser the cookie that ties a code to it. */
export const signInOptionsSchema = z.object({ email: z.boolean(), wallet: z.boolean() });

/**
 * What an outside wallet signs, built here for both sides: the server sends it and the browser rebuilds it and compares
 * every character before the wallet sees it. The purposes differ from the one for linking a source of funds.
 */
export interface WalletLoginText {
  purpose: "SIGN_IN" | "LINK" | "STEP_UP"; origin: string; address: string; networkPassphrase: string; epoch: string;
  /** For LINK and STEP_UP. */
  userId: string | null;
  /** For STEP_UP: the change, and what it is for as a hash. */
  step: { action: StepAction; target: string } | null;
  challengeId: string; nonce: string; expiresAt: string;
}
export const WALLET_LOGIN_PURPOSE = { SIGN_IN: "SIGN_IN_TO_SYNC", LINK: "LINK_LOGIN_WALLET", STEP_UP: "STEP_UP_LOGIN" } as const;
const STEP_WORDS: Record<StepAction, string> = {
  LINK_EMAIL: "adding an email address", CHANGE_EMAIL: "changing your email address", LINK_WALLET: "adding a wallet to sign in",
  REMOVE_METHOD: "removing a way to sign in", FIRST_PASSKEY: "adding your first passkey",
  BUSINESS_ROLES: "changing roles in a business", BUSINESS_RECEIVING: "changing a business's receiving address",
  CLOSE_ACCOUNT: "closing your account", PRIVATE_MEMBER: "setting your private address in a group",
};
export function walletLoginMessage(x: WalletLoginText): string {
  const asks = x.purpose === "SIGN_IN" ? "sign in to Sync with this Stellar account"
    : x.purpose === "LINK" ? "add this Stellar account as a way to sign in to your Sync profile" : `confirm ${STEP_WORDS[x.step!.action]} on your Sync profile`;
  return [
    `${x.origin} asks you to ${asks}.`,
    "This signs no transaction, moves no money and does not link a source of funds.",
    "",
    "App: Sync", `Origin: ${x.origin}`, `Address: ${x.address}`, `Network: ${x.networkPassphrase}`, `Network epoch: ${x.epoch}`,
    `Purpose: ${WALLET_LOGIN_PURPOSE[x.purpose]}`,
    ...(x.userId ? [`Profile: ${x.userId}`] : []),
    ...(x.step ? [`Action: ${x.step.action}`, `Target: ${x.step.target}`] : []),
    `Challenge: ${x.challengeId}`, `Nonce: ${x.nonce}`, `Expires: ${x.expiresAt}`,
  ].join("\n");
}
/** The same as entries of a transaction that can never be submitted, for wallets that sign no text. In this order, all of them. */
export function walletLoginEntries(x: WalletLoginText): [string, string][] {
  return [
    [`${new URL(x.origin).hostname} auth`.slice(0, 64), x.nonce],
    ["sync app", "Sync"], ["sync origin", x.origin.slice(0, 64)], ["sync address", x.address], ["sync network", x.networkPassphrase], ["sync epoch", x.epoch],
    ["sync purpose", WALLET_LOGIN_PURPOSE[x.purpose]],
    ...(x.userId ? [["sync profile", x.userId] as [string, string]] : []),
    ...(x.step ? [["sync step", x.step.action], ["sync target", x.step.target]] as [string, string][] : []),
    ["sync challenge", x.challengeId], ["sync expires", x.expiresAt], ["sync moves money", "no"],
  ];
}

const mine = { auth: "session", personal: true, notFound: "RESOURCE_NOT_FOUND", params: z.strictObject({ id: z.string().min(1).max(64) }) } as const;
export const signInRoutes = {
  signInOptions: { method: "GET", path: "/v1/auth/options", summary: "Which ways to sign in are switched on", auth: "none", response: signInOptionsSchema },
  emailStart: { bounded: true, method: "POST", path: "/v1/auth/email/start", summary: "Send a sign-in or confirmation code; the answer never says whether the address is known", auth: "optional", body: emailStartRequestSchema, response: emailStartedSchema },
  emailResend: { bounded: true, method: "POST", path: "/v1/auth/email/resend", summary: "Send a new code; the earlier one stops working", auth: "optional", body: emailResendRequestSchema, response: emailStartedSchema },
  emailVerify: { bounded: true, method: "POST", path: "/v1/auth/email/verify", summary: "Use a code, once, in the browser that asked for it", auth: "optional", body: emailVerifyRequestSchema, response: signInResultSchema, replay: false },
  walletLoginChallenge: { bounded: true, method: "POST", path: "/v1/auth/wallet/challenge", summary: "What an outside wallet signs to sign in; it moves nothing", auth: "optional", body: walletLoginChallengeRequestSchema, response: linkChallengeSchema, replay: false },
  walletLoginVerify: { bounded: true, method: "POST", path: "/v1/auth/wallet/verify", summary: "Use a wallet's signature, once, in the browser that asked for it", auth: "optional", body: linkVerifyRequestSchema, response: signInResultSchema, replay: false },
  stepUpChallenge: { bounded: true, method: "POST", path: "/v1/auth/step-up/challenge", summary: "Challenge for a passkey to confirm one change to how the member signs in", auth: "session", body: z.strictObject({ step }), response: challengeResponseSchema, replay: false },
  stepUpVerify: { bounded: true, method: "POST", path: "/v1/auth/step-up/verify", summary: "The passkey's confirmation, good for that one change for five minutes", auth: "session", body: stepUpVerifyRequestSchema, response: okSchema, replay: false },
  completeProfile: { method: "POST", path: "/v1/me/profile", summary: "Choose a username and display name, once", auth: "session", body: completeProfileRequestSchema, response: profileSchema },
  loginMethods: { method: "GET", path: "/v1/me/login-methods", summary: "How the member signs in", auth: "session", response: loginMethodsSchema },
  removeLoginMethod: { ...mine, method: "DELETE", path: "/v1/me/login-methods/:id", summary: "Stop signing in with an email address or wallet; never the last way in", body: emptySchema, response: loginMethodsSchema },
  mySessions: { method: "GET", path: "/v1/me/sessions", summary: "Where the member is signed in", auth: "session", response: sessionListSchema },
  endSession: { ...mine, method: "DELETE", path: "/v1/me/sessions/:id", summary: "End one of the member's sessions", body: emptySchema, response: okSchema },
  logoutEverywhere: { method: "POST", path: "/v1/auth/logout-all", summary: "End every session of the member, this one included", auth: "session", body: emptySchema, response: okSchema, replay: false },
} as const satisfies Record<string, RouteDef>;

export type SignInOptions = z.infer<typeof signInOptionsSchema>;
export type EmailStartRequest = z.infer<typeof emailStartRequestSchema>;
export type EmailStarted = z.infer<typeof emailStartedSchema>;
export type EmailVerifyRequest = z.infer<typeof emailVerifyRequestSchema>;
export type WalletLoginChallengeRequest = z.infer<typeof walletLoginChallengeRequestSchema>;
export type LoginMethods = z.infer<typeof loginMethodsSchema>;
export type SignInResult = z.infer<typeof signInResultSchema>;
export type StepUpVerifyRequest = z.infer<typeof stepUpVerifyRequestSchema>;
export type CompleteProfileRequest = z.infer<typeof completeProfileRequestSchema>;
export type SessionList = z.infer<typeof sessionListSchema>;
