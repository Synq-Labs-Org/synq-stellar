/**
 * Signing in, adding a login wallet, and confirming changes with an outside Stellar account (G address).
 * Reuses SEP-53, SEP-10-style envelope building/verification, and account threshold reading from wallets.ts, with
 * distinct purposes and tables so a funding-wallet proof never works here and vice versa.
 *
 * The account's master key must be above zero and reach the HIGH threshold on the network at every sign-in, link and
 * step-up. An account that does not exist yet is accepted as the plain key it is. Nothing signed is ever submitted.
 * A wallet linked only as a funding source (wallet_bindings) never signs in as that member or changes that member.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal, STELLAR_TESTNET_EPOCH, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { walletLoginEntries, walletLoginMessage, type StepAction, type StepRequest, type WalletLoginText } from "@sync-stellar/schemas";
import { admitFrom, canonicalStep, queueNotice, type EmailKeys } from "./email-address.ts";
import { allowedProofs, isBusinessStepAction, linkMethod, recordFirstPasskeyProof, recordStepUp, signInWith, walletLookup } from "./principals.ts";
import { createSessions, hashToken, type SessionView } from "./sessions.ts";
import {
  assertHighControl, buildSep10Challenge, CHALLENGE_UUID, NOBODY, refuseWalletProof,
  verifyWalletProof, WALLET_CHALLENGE_TTL_SECONDS, type LinkChallenge, type LinkMethod,
} from "./wallets.ts";

export type WalletLoginPurpose = "SIGN_IN" | "LINK" | "STEP_UP";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

interface ChallengeRow {
  id: string;
  purpose: WalletLoginPurpose;
  user_id: string | null;
  asked_by: string;
  step_action: StepAction | null;
  step_target: string | null;
  origin: string;
  network_id: string;
  epoch: string;
  address: string;
  method: LinkMethod;
  payload: string;
  expired: boolean;
}

export type WalletLoginInput =
  | { readonly purpose: "SIGN_IN"; readonly address: string; readonly method: LinkMethod; readonly networkPassphrase: string }
  | { readonly purpose: "LINK"; readonly address: string; readonly method: LinkMethod; readonly networkPassphrase: string }
  | { readonly purpose: "STEP_UP"; readonly address: string; readonly method: LinkMethod; readonly networkPassphrase: string; readonly step: StepRequest };

export type WalletLoginVerifyInput = {
  readonly challengeId: string;
  readonly networkPassphrase: string;
  readonly signature?: string | undefined;
  readonly transaction?: string | undefined;
};

export type WalletLoginOutcome =
  | { readonly result: "SIGNED_IN"; readonly session: SessionView & { readonly token: string } }
  | { readonly result: "LINKED" }
  | { readonly result: "CONFIRMED" };

export function createWalletLogin(config: {
  pool: Pool;
  client: ChainClient;
  origins: readonly string[];
  keys?: EmailKeys | null;
  sessionTtlSeconds?: number;
  registrationsPerIpPerDay?: number;
  now?: () => number;
}) {
  const { pool, client, origins, keys = null } = config;
  const now = config.now ?? Date.now;
  const sessions = createSessions(pool, { ttlSeconds: config.sessionTtlSeconds ?? 12 * 3600, now });
  const perDay = config.registrationsPerIpPerDay ?? 20;

  const requireOrigin = (origin: string) => {
    if (!origins.includes(origin)) throw new Refusal("ORIGIN_REFUSED");
  };
  const requireNetwork = (passphrase: string) => {
    if (passphrase !== TESTNET_PASSPHRASE) throw refuseWalletProof("NETWORK");
  };

  function payloadFor(method: LinkMethod, x: Omit<WalletLoginText, "nonce" | "networkPassphrase" | "epoch" | "expiresAt"> & { nonce: Buffer; issuedMs: number; expiresAt: Date }): string {
    const text = {
      ...x, networkPassphrase: TESTNET_PASSPHRASE, epoch: STELLAR_TESTNET_EPOCH, expiresAt: x.expiresAt.toISOString(),
      nonce: x.nonce.toString(method === "SEP53_MESSAGE" ? "base64url" : "base64"),
    };
    if (method === "SEP53_MESSAGE") return walletLoginMessage(text);
    // The first entry, the site's own with the nonce, is added by the builder.
    return buildSep10Challenge({ origin: x.origin, address: x.address, nonce: x.nonce, issuedMs: x.issuedMs, expiresAt: x.expiresAt, entries: walletLoginEntries(text).slice(1) });
  }

  const consumeOnly = (id: string) =>
    pool.query("UPDATE wallet_login_challenges SET consumed_at = clock_timestamp() WHERE id = $1 AND consumed_at IS NULL", [id]);

  return {
    async challenge(
      browser: { readonly flow: string; readonly origin: string },
      holder: { readonly userId: string; readonly hash: string } | null,
      input: WalletLoginInput,
    ): Promise<LinkChallenge> {
      requireOrigin(browser.origin);
      requireNetwork(input.networkPassphrase);
      if (input.purpose !== "SIGN_IN" && !holder) throw new Refusal("UNAUTHENTICATED");
      if (!StrKey.isValidEd25519PublicKey(input.address) || input.address === NOBODY) {
        throw new Refusal("REQUEST_INVALID", { field: "address" });
      }
      const step = input.purpose === "STEP_UP" ? canonicalStep(keys, input.step) : null;
      if (step && isBusinessStepAction(step.action)) {
        const allowed = await allowedProofs(pool, holder!.userId, step.action);
        if (!allowed.includes("WALLET")) {
          throw new Refusal("CONFIRMATION_REQUIRED", allowed.length ? {} : { field: "PASSKEY_REQUIRED" });
        }
      }
      await pool.query("DELETE FROM wallet_login_challenges WHERE expires_at <= clock_timestamp()");
      const { rows } = await pool.query<{ issued: Date }>("SELECT clock_timestamp() AS issued");
      const id = randomUUID();
      const issuedMs = rows[0]!.issued.getTime();
      const expiresAt = new Date((Math.floor(issuedMs / 1000) + WALLET_CHALLENGE_TTL_SECONDS) * 1000);
      const userId = input.purpose === "SIGN_IN" ? null : holder!.userId;
      const askedBy = input.purpose === "SIGN_IN" ? browser.flow : holder!.hash;
      const payload = payloadFor(input.method, {
        purpose: input.purpose,
        userId,
        step,
        challengeId: id,
        origin: browser.origin,
        address: input.address,
        nonce: randomBytes(48),
        issuedMs,
        expiresAt,
      });
      await pool.query(
        `INSERT INTO wallet_login_challenges (id, purpose, user_id, asked_by, step_action, step_target, origin, network_id, epoch, address, method, payload, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id, input.purpose, userId, askedBy, step?.action ?? null, step?.target ?? null,
          browser.origin, client.network.networkId, STELLAR_TESTNET_EPOCH, input.address, input.method, payload, expiresAt,
        ],
      );
      return { challengeId: id, method: input.method, payload, networkPassphrase: TESTNET_PASSPHRASE, expiresAt };
    },

    async verify(
      browser: { readonly flow: string; readonly ip: string; readonly origin: string; readonly platform: string | null },
      holder: { readonly userId: string; readonly hash: string } | null,
      input: WalletLoginVerifyInput,
    ): Promise<WalletLoginOutcome> {
      requireOrigin(browser.origin);
      if (!CHALLENGE_UUID.test(input.challengeId)) throw refuseWalletProof("UNKNOWN");
      const { rows } = await pool.query<ChallengeRow>(
        "SELECT *, expires_at <= clock_timestamp() AS expired FROM wallet_login_challenges WHERE id = $1 AND consumed_at IS NULL",
        [input.challengeId],
      );
      const row = rows[0];
      if (!row) throw refuseWalletProof("UNKNOWN");
      if (row.purpose !== "SIGN_IN") {
        if (!holder) throw new Refusal("UNAUTHENTICATED");
        // Another member's challenge is neither consumed nor distinguished from missing.
        if (row.user_id !== holder.userId) throw refuseWalletProof("UNKNOWN");
      }
      const askedBy = row.purpose === "SIGN_IN" ? browser.flow : holder!.hash;
      // Do not let a different flow or session burn the owner's challenge.
      if (row.asked_by !== askedBy) throw refuseWalletProof("SESSION");
      if (row.expired) {
        await consumeOnly(row.id);
        throw refuseWalletProof("EXPIRED");
      }
      if (row.origin !== browser.origin) {
        await consumeOnly(row.id);
        throw refuseWalletProof("ORIGIN");
      }
      try {
        requireNetwork(input.networkPassphrase);
        if (row.network_id !== client.network.networkId || row.epoch !== STELLAR_TESTNET_EPOCH) throw refuseWalletProof("NETWORK");
        verifyWalletProof(row, input);
      } catch (error) {
        await consumeOnly(row.id);
        throw error;
      }
      // Network read happens outside the database transaction.
      await assertHighControl(client, row.address);
      const lookup = walletLookup(row.network_id, row.epoch, row.address);
      return withTransaction(pool, async (db) => {
        const consumed = await db.query<ChallengeRow>(
          `UPDATE wallet_login_challenges SET consumed_at = clock_timestamp()
            WHERE id = $1 AND consumed_at IS NULL AND expires_at > clock_timestamp() AND asked_by = $2
              AND (purpose = 'SIGN_IN' OR user_id = $3)
            RETURNING *, false AS expired`,
          [row.id, askedBy, row.purpose === "SIGN_IN" ? null : holder!.userId],
        );
        const used = consumed.rows[0];
        if (!used) throw refuseWalletProof("UNKNOWN");
        if (used.network_id !== client.network.networkId || used.epoch !== STELLAR_TESTNET_EPOCH) throw refuseWalletProof("NETWORK");
        if (used.origin !== browser.origin) throw refuseWalletProof("ORIGIN");
        if (used.purpose === "SIGN_IN") {
          const { userId } = await signInWith(
            db,
            { kind: "WALLET", lookup, address: used.address },
            client.network.networkId,
            admitFrom(sha256(browser.ip), perDay),
          );
          const platform = browser.platform ? browser.platform.slice(0, 40) : null;
          const session = await sessions.issue(userId, { method: "WALLET", platform }, db);
          await recordFirstPasskeyProof(db, userId, hashToken(session.token), "WALLET");
          return { result: "SIGNED_IN" as const, session };
        }
        if (used.purpose === "LINK") {
          const already = await db.query(
            "SELECT 1 FROM login_methods WHERE user_id = $1 AND kind = 'WALLET' AND lookup = $2 AND removed_at IS NULL",
            [holder!.userId, lookup],
          );
          await linkMethod(db, holder!.userId, holder!.hash, { kind: "WALLET", lookup, address: used.address });
          if (!already.rowCount && keys) {
            const email = await db.query<{ sealed_email: string }>(
              "SELECT sealed_email FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL' AND removed_at IS NULL",
              [holder!.userId],
            );
            if (email.rows[0]?.sealed_email) {
              await queueNotice(db, keys, "METHOD_ADDED", email.rows[0].sealed_email);
            }
          }
          return { result: "LINKED" as const };
        }
        const active = await db.query(
          "SELECT 1 FROM login_methods WHERE user_id = $1 AND kind = 'WALLET' AND lookup = $2 AND removed_at IS NULL",
          [holder!.userId, lookup],
        );
        if (!active.rowCount) throw new Refusal("CONFIRMATION_REQUIRED");
        await recordStepUp(db, holder!.userId, holder!.hash, { action: used.step_action!, target: used.step_target! }, "WALLET");
        return { result: "CONFIRMED" as const };
      });
    },
  };
}

export type WalletLoginService = ReturnType<typeof createWalletLogin>;
