/**
 * Outbox worker for transactional emails.
 * Claims due rows with SKIP LOCKED, codes first, re-checks expiry and challenge status/generation before sending,
 * keeps the exact same idempotency key (`otp/<id>` or `notice/<id>`) across retries and crashes,
 * and erases sealed content as soon as a row reaches a final state. A code is given up after a few attempts; a notice
 * about the account is tried, ever more rarely, until its row ends.
 */
import { randomInt } from "node:crypto";
import { ADDRESS_USE, outboxUse, type EmailKeys, type OutboxContent } from "@sync-stellar/identity";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import type { TransactionalEmailAdapter } from "./provider.ts";
import { preparePictures } from "./picture.ts";
import { renderEmail, type OutboxTemplate, type RenderedEmail } from "./templates.ts";

export interface EmailOutboxWorkerOptions {
  readonly pool: Pool;
  readonly keys: EmailKeys;
  readonly adapter: TransactionalEmailAdapter;
  readonly pollMs?: number;
  readonly batchSize?: number;
  readonly leaseSeconds?: number;
  readonly maxAttempts?: number;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

export interface EmailOutboxWorker {
  /** Processes up to one batch of due rows; returns how many rows were claimed. */
  tick(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

interface ClaimedRow {
  id: string;
  challenge_id: string | null;
  generation: number | null;
  template: OutboxTemplate;
  sealed: string | null;
  attempts: number;
  expires_at: Date;
  challenge_status: string | null;
  challenge_generation: number | null;
  challenge_expires_at: Date | null;
}

const DEFAULT_POLL_MS = 1000;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_LEASE_SECONDS = 60;
const DEFAULT_MAX_ATTEMPTS = 8;
/** The longest pause between two attempts at a notice: how late it can be once the sender is back. */
const NOTICE_PAUSE_MS = 15 * 60_000;

const idempotencyKeyFor = (row: Pick<ClaimedRow, "id" | "template">): string =>
  `${row.template === "CODE" ? "otp" : "notice"}/${row.id}`;

function isSupersededOrExpired(row: ClaimedRow, nowMs: number): boolean {
  if (!row.sealed) return true;
  if (row.expires_at.getTime() <= nowMs) return true;
  if (row.challenge_id !== null) {
    if (row.challenge_status !== "OPEN") return true;
    if (row.challenge_generation !== row.generation) return true;
    if (!row.challenge_expires_at || row.challenge_expires_at.getTime() <= nowMs) return true;
  }
  return false;
}

function backoffMs(notice: boolean, attempts: number, retryAfterSeconds?: number): number {
  const asked = retryAfterSeconds === undefined ? undefined : retryAfterSeconds * 1000;
  const grown = Math.min(notice ? NOTICE_PAUSE_MS : 60_000, 1000 * 2 ** Math.min(attempts, notice ? 10 : 6));
  // Over a day a notice never comes back sooner than its own growing pause, however short a wait the sender names.
  const base = notice ? Math.max(grown, asked ?? 0) : asked ?? grown;
  const jitter = randomInt(0, 500);
  return base + jitter;
}

export function createEmailOutboxWorker(options: EmailOutboxWorkerOptions): EmailOutboxWorker {
  const { pool, keys, adapter } = options;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});

  // Done now so that the first email does not pay for it. It cannot fail; a picture that cannot be made is left out.
  void preparePictures();

  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let currentTick: Promise<number> | null = null;

  async function claimDue(): Promise<{ send: ClaimedRow[]; dropped: number }> {
    const nowDate = new Date(now());
    const leaseUntil = new Date(nowDate.getTime() + leaseSeconds * 1000);
    return withTransaction(pool, async (db) => {
      const { rows } = await db.query<ClaimedRow>(
        `SELECT o.id, o.challenge_id, o.generation, o.template, o.sealed, o.attempts, o.expires_at,
                c.status AS challenge_status, c.generation AS challenge_generation, c.expires_at AS challenge_expires_at
           FROM email_outbox o
           LEFT JOIN email_challenges c ON c.id = o.challenge_id
          WHERE o.state IN ('PENDING','UNKNOWN','SENDING') AND o.next_at <= $1
          ORDER BY (o.template <> 'CODE'), o.next_at ASC, o.created_at ASC
          LIMIT $2
          FOR UPDATE OF o SKIP LOCKED`,
        [nowDate, batchSize],
      );
      const send: ClaimedRow[] = [];
      let dropped = 0;
      for (const row of rows) {
        if (isSupersededOrExpired(row, nowDate.getTime())) {
          await db.query(
            "UPDATE email_outbox SET state = 'DROPPED', sealed = NULL, done_at = $2 WHERE id = $1",
            [row.id, nowDate],
          );
          dropped++;
          continue;
        }
        const nextAttempts = row.attempts + 1;
        await db.query(
          "UPDATE email_outbox SET state = 'SENDING', attempts = $2, next_at = $3 WHERE id = $1",
          [row.id, nextAttempts, leaseUntil],
        );
        send.push({ ...row, attempts: nextAttempts });
      }
      return { send, dropped };
    });
  }

  async function finishRetry(row: ClaimedRow, state: "PENDING" | "UNKNOWN", retryAfterSeconds?: number): Promise<void> {
    const nowMs = now();
    const nowDate = new Date(nowMs);
    const notice = row.template !== "CODE";
    const delay = backoffMs(notice, row.attempts, retryAfterSeconds);
    const nextAt = new Date(nowMs + delay);
    if ((!notice && row.attempts >= maxAttempts) || row.expires_at.getTime() <= nowMs) {
      const terminal = row.expires_at.getTime() <= nowMs ? "DROPPED" : "FAILED";
      await pool.query(
        "UPDATE email_outbox SET state = $2, sealed = NULL, done_at = $3 WHERE id = $1 AND state = 'SENDING'",
        [row.id, terminal, nowDate],
      );
      return;
    }
    if (row.challenge_id !== null) {
      // Drop immediately if the challenge stopped being valid while the provider call was in flight.
      const dropped = await pool.query(
        `UPDATE email_outbox o SET state = 'DROPPED', sealed = NULL, done_at = $2
          WHERE o.id = $1 AND o.state = 'SENDING'
            AND NOT EXISTS (
              SELECT 1 FROM email_challenges c
               WHERE c.id = o.challenge_id AND c.status = 'OPEN' AND c.generation = o.generation AND c.expires_at > $2
            )`,
        [row.id, nowDate],
      );
      if (dropped.rowCount) return;
    }
    // Keep sealed content so the retry sends the exact same payload under the exact same idempotency key.
    await pool.query(
      "UPDATE email_outbox SET state = $2, next_at = $3 WHERE id = $1 AND state = 'SENDING'",
      [row.id, state, nextAt],
    );
  }

  async function processRow(row: ClaimedRow): Promise<void> {
    let content: OutboxContent;
    let rendered: RenderedEmail;
    try {
      // A passkey or closing notice carries only the address, sealed as the profile keeps it: whoever wrote it had no keys.
      content = row.template.startsWith("PASSKEY_") || row.template.startsWith("CLOSE_")
        ? { to: keys.open(row.sealed!, ADDRESS_USE) }
        : JSON.parse(keys.open(row.sealed!, outboxUse(row.id))) as OutboxContent;
      rendered = await renderEmail(row.template, content.code);
    } catch {
      log(`email outbox failed op=${row.id} reason=UNREADABLE`);
      await pool.query(
        "UPDATE email_outbox SET state = 'FAILED', sealed = NULL, done_at = $2 WHERE id = $1 AND state = 'SENDING'",
        [row.id, new Date(now())],
      );
      return;
    }

    if (rendered.images.length === 0) log(`email outbox picture unavailable op=${row.id} template=${row.template}`);

    const result = await adapter.send({
      operationId: row.id,
      idempotencyKey: idempotencyKeyFor(row),
      template: row.template,
      recipient: content.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      images: rendered.images,
      expiresAt: row.expires_at.toISOString(),
    });

    const nowDate = new Date(now());
    if (result.state === "ACCEPTED") {
      await pool.query(
        "UPDATE email_outbox SET state = 'ACCEPTED', provider_id = $2, sealed = NULL, done_at = $3 WHERE id = $1 AND state = 'SENDING'",
        [row.id, result.providerMessageId, nowDate],
      );
      log(`email outbox accepted op=${row.id} template=${row.template}`);
      return;
    }
    if (result.state === "TERMINAL") {
      await pool.query(
        "UPDATE email_outbox SET state = 'FAILED', sealed = NULL, done_at = $2 WHERE id = $1 AND state = 'SENDING'",
        [row.id, nowDate],
      );
      log(`email outbox failed op=${row.id} reason=${result.reasonCode}`);
      return;
    }
    log(`email outbox retry op=${row.id} state=${result.state} attempt=${row.attempts}`);
    await finishRetry(row, result.state === "UNKNOWN" ? "UNKNOWN" : "PENDING", result.retryAfterSeconds);
  }

  async function tick(): Promise<number> {
    if (currentTick) return currentTick;
    currentTick = (async () => {
      const { send, dropped } = await claimDue();
      for (const row of send) await processRow(row);
      return send.length + dropped;
    })().finally(() => { currentTick = null; });
    return currentTick;
  }

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      if (!running) return;
      void tick()
        .catch(() => { log("email outbox tick failed"); })
        .finally(() => { schedule(); });
    }, pollMs);
    timer.unref?.();
  }

  return {
    tick,
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    async stop() {
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (currentTick) {
        await currentTick.catch(() => {});
      }
    },
  };
}
