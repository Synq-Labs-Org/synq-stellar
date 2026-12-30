/**
 * Stores preferences and mandate candidates around the pure mandate package. Nothing here changes a mandate's state:
 * only confirmed chain facts may do that, and the API never writes them.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { Refusal } from "@sync-stellar/domain";
import {
  approvalSummary, compileMandate, confirmPreferences, detectConflicts, encodeParams, extractCandidate, paramsToScVal, ruleBasedExtractor,
  type CandidatePreferences, type ConfirmedPreferences, type MandateParams, type MandateTerms, type PreferenceExtractor, type Preferences,
} from "@sync-stellar/mandate";
import { mandateParamsSchema, type Mandate, type MandateParamsDto, type PreferencesResponse } from "@sync-stellar/schemas";
import type { ConversationPort, DeploymentPort, MandatePort, OperationRequest } from "../ports.ts";

const MESSAGE_WINDOW = 200;

interface PreferenceRow { revision: number; body: CandidatePreferences | ConfirmedPreferences; confirmed_at: Date | null }
interface MandateRow {
  group_id: string; version: number; hash: string; state: Mandate["state"]; params: MandateParamsDto; terms: MandateTerms; created_at: Date;
}

const notFound = (): Refusal => new Refusal("RESOURCE_NOT_FOUND");

function toResponse(row: PreferenceRow | undefined): PreferencesResponse {
  if (!row) return { preference: null };
  return {
    preference: {
      revision: row.revision, status: row.body.status, confirmedAt: row.confirmed_at?.toISOString() ?? null,
      extractor: row.body.extractor, preferences: row.body.preferences as NonNullable<PreferencesResponse["preference"]>["preferences"],
    },
  };
}

export function paramsToDto(params: MandateParams): MandateParamsDto {
  return mandateParamsSchema.parse(JSON.parse(JSON.stringify(params, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))));
}

export function paramsFromDto(dto: MandateParamsDto): MandateParams {
  return {
    ...dto,
    debt: dto.debt === null ? null : { ...dto.debt, maxDebt: BigInt(dto.debt.maxDebt) },
    maxAction: BigInt(dto.maxAction), maxPeriodSpend: BigInt(dto.maxPeriodSpend), periodSecs: BigInt(dto.periodSecs),
    agentBudget: BigInt(dto.agentBudget), agentExpiresAt: BigInt(dto.agentExpiresAt), oracleMaxAge: BigInt(dto.oracleMaxAge),
    approvalDeadline: BigInt(dto.approvalDeadline), expiresAt: BigInt(dto.expiresAt),
  };
}

function toMandate(row: MandateRow): Mandate {
  return {
    id: row.hash, groupId: row.group_id, version: row.version, state: row.state, summary: approvalSummary(paramsFromDto(row.params)),
    params: row.params, terms: { ...row.terms, assets: [...row.terms.assets], protocols: [...row.terms.protocols], sourceMessageIds: [...row.terms.sourceMessageIds] },
    createdAt: row.created_at.toISOString(),
  };
}

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { broken = true; });
    throw error;
  } finally {
    client.release(broken);
  }
}

export function mandatePort(
  pool: Pool, conversation: ConversationPort, deployment: DeploymentPort, extractor: PreferenceExtractor = ruleBasedExtractor,
): MandatePort {
  async function latest(userId: string, groupId: string): Promise<PreferenceRow | undefined> {
    const result = await pool.query<PreferenceRow>(
      "SELECT revision, body, confirmed_at FROM preferences WHERE group_id = $1 AND user_id = $2 ORDER BY revision DESC LIMIT 1",
      [groupId, userId],
    );
    return result.rows[0];
  }

  async function ownMessages(userId: string, groupId: string) {
    const result = await pool.query<{ id: string; text: string }>(
      `SELECT id, payload->>'text' AS text FROM chat_events WHERE group_id = $1 AND actor = $2 AND kind = 'MESSAGE' AND NOT (payload ? 'erased')
        ORDER BY seq DESC LIMIT ${MESSAGE_WINDOW}`,
      [groupId, userId],
    );
    return result.rows.reverse().map((m) => ({ id: m.id, authorId: userId, text: m.text }));
  }

  /** The group's contract address and the actor's account, both from stored state. */
  async function addresses(userId: string, groupId: string): Promise<{ mandate: string; account: string }> {
    const result = await pool.query<{ mandate: string | null; smart_account: string | null }>(
      `SELECT g.mandate, u.smart_account FROM groups g
         JOIN memberships m ON m.group_id = g.id AND m.user_id = $2 AND m.status = 'ACTIVE'
         JOIN users u ON u.id = m.user_id WHERE g.id = $1`,
      [groupId, userId],
    );
    const row = result.rows[0];
    if (!row) throw new Refusal("GROUP_NOT_FOUND");
    if (row.mandate === null) throw new Refusal("NOT_DEPLOYED");
    if (row.smart_account === null) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    return { mandate: row.mandate, account: row.smart_account };
  }

  async function memberCall(
    userId: string, groupId: string, kind: "PAUSE" | "AGENT_REVOKE", fn: string, effect: string,
  ): Promise<OperationRequest> {
    await conversation.getGroup(userId, groupId);
    const { mandate, account } = await addresses(userId, groupId);
    return {
      kind, groupId,
      invocation: { contract: mandate, function: fn, args: [{ name: "member", type: "address", value: account }], subInvocations: [] },
      summary: [effect, `Member: ${account}`, `Mandate contract: ${mandate}`].join("\n"),
    };
  }

  /** Not found for a mandate of a group the actor does not belong to. */
  async function memberMandate(userId: string, mandateHash: string): Promise<MandateRow> {
    if (!/^[0-9a-f]{64}$/.test(mandateHash)) throw notFound();
    const result = await pool.query<MandateRow>(
      `SELECT n.group_id, n.version, n.hash, n.state, n.params, n.terms, n.created_at FROM mandates n
         JOIN memberships m ON m.group_id = n.group_id AND m.user_id = $2 AND m.status = 'ACTIVE' WHERE n.hash = $1`,
      [mandateHash, userId],
    );
    if (!result.rows[0]) throw notFound();
    return result.rows[0];
  }

  return {
    async getPreferences(userId, groupId) {
      await conversation.getGroup(userId, groupId);
      return toResponse(await latest(userId, groupId));
    },

    async extractPreferences(userId, groupId) {
      await conversation.getGroup(userId, groupId);
      const candidate = await extractCandidate(extractor, userId, await ownMessages(userId, groupId));
      const sources = [...new Set(Object.values(candidate.preferences).flatMap((p) => p.sourceMessageIds))];
      const inserted = await pool.query<PreferenceRow>(
        `INSERT INTO preferences (group_id, user_id, revision, body, source_event_ids)
         SELECT $1, $2, COALESCE(max(revision), 0) + 1, $3::jsonb, $4::uuid[] FROM preferences WHERE group_id = $1 AND user_id = $2
         RETURNING revision, body, confirmed_at`,
        [groupId, userId, JSON.stringify(candidate), sources],
      ).catch((error: { code?: string }) => {
        // A concurrent extraction took this revision number.
        if (error.code === "23505") throw new Refusal("STALE_REVISION");
        throw error;
      });
      const row = inserted.rows[0]!;
      await conversation.appendEvent(userId, groupId, {
        kind: "PREFERENCES_EXTRACTED", payload: { userId, revision: row.revision }, clientKey: `preferences:extracted:${row.revision}`,
      });
      return toResponse(row);
    },

    async confirmPreferences(userId, groupId, input) {
      await conversation.getGroup(userId, groupId);
      const current = await latest(userId, groupId);
      if (!current) throw new Refusal("PREFERENCES_MISSING");
      const card = {
        kind: "PREFERENCES_CONFIRMED" as const, payload: { userId, revision: input.revision }, clientKey: `preferences:confirmed:${input.revision}`,
      };
      if (current.revision === input.revision && current.body.status !== "CANDIDATE") {
        // Saved but the process died before the card: the same confirmation again writes it. Anything else is stale.
        const written = await pool.query("SELECT 1 FROM chat_events WHERE group_id = $1 AND actor = $2 AND client_key = $3", [groupId, userId, card.clientKey]);
        const stored = current.body.preferences as unknown as Record<string, unknown>;
        if (written.rowCount || Object.entries(input.edits ?? {}).some(([field, edit]) => !isDeepStrictEqual(stored[field], edit))) {
          throw new Refusal("STALE_REVISION");
        }
        await conversation.appendEvent(userId, groupId, card);
        return toResponse(current);
      }
      if (current.revision !== input.revision || current.body.status !== "CANDIDATE") throw new Refusal("STALE_REVISION");
      const confirmedAt = new Date();
      const confirmed = confirmPreferences(current.body, userId, confirmedAt, (input.edits ?? {}) as Partial<Preferences>);
      const own = new Set((await ownMessages(userId, groupId)).map((m) => m.id));
      for (const [field, entry] of Object.entries(confirmed.preferences)) {
        if (entry.sourceMessageIds.some((id) => !own.has(id))) throw new Refusal("SOURCE_MESSAGE_UNKNOWN", { field });
      }
      const updated = await pool.query<PreferenceRow>(
        `UPDATE preferences SET body = $4::jsonb, confirmed_at = $5 WHERE group_id = $1 AND user_id = $2 AND revision = $3 AND confirmed_at IS NULL
         RETURNING revision, body, confirmed_at`,
        [groupId, userId, input.revision, JSON.stringify(confirmed), confirmedAt],
      );
      if (!updated.rows[0]) throw new Refusal("STALE_REVISION");
      await conversation.appendEvent(userId, groupId, card);
      return toResponse(updated.rows[0]);
    },

    async list(userId, groupId) {
      await conversation.getGroup(userId, groupId);
      const result = await pool.query<MandateRow>(
        "SELECT group_id, version, hash, state, params, terms, created_at FROM mandates WHERE group_id = $1 ORDER BY version DESC LIMIT 50",
        [groupId],
      );
      return result.rows.map(toMandate);
    },

    async compile(userId, groupId, input) {
      const group = await conversation.getGroup(userId, groupId);
      const members = await conversation.listMembers(userId, groupId);
      const rows = await pool.query<{ body: ConfirmedPreferences }>(
        `SELECT DISTINCT ON (user_id) body FROM preferences WHERE group_id = $1 AND confirmed_at IS NOT NULL
          AND user_id = ANY($2::uuid[]) ORDER BY user_id, revision DESC`,
        [groupId, members.map((m) => m.userId)],
      );
      const confirmed = rows.rows.map((r) => r.body);
      // Disagreement is reported without needing anything from the chain.
      const conflicts = detectConflicts(members.map((m) => m.userId), confirmed);
      if (conflicts.length) return { outcome: "CONFLICTS", conflicts: JSON.parse(JSON.stringify(conflicts)) };

      const accounts = members.map((m) => {
        if (m.smartAccount === null) throw new Refusal("MEMBER_ACCOUNT_MISSING");
        return { userId: m.userId, address: m.smartAccount };
      });
      const context = await deployment.compileContext(groupId);
      const expiresAt = context.now + BigInt(input.durationSeconds);
      return inTransaction(pool, async (client) => {
        await client.query("SELECT 1 FROM groups WHERE id = $1 FOR NO KEY UPDATE", [groupId]);
        const next = await client.query<{ version: number }>("SELECT COALESCE(max(version), 0) + 1 AS version FROM mandates WHERE group_id = $1", [groupId]);
        // With a chain to read, the number is the one the contract will accept, and a draft that was never proposed is replaced.
        const version = context.nextVersion ?? next.rows[0]!.version;
        const compiled = compileMandate({
          members: accounts, confirmed, pools: context.pools,
          context: {
            version, groupId: group.chainGroupId, networkId: context.networkId, vault: context.vault,
            authority: context.authority, asset: context.asset, agent: context.agent, agentExpiresAt: expiresAt,
            approvalDeadline: context.now + BigInt(input.approvalWindowSeconds), expiresAt, now: context.now,
          },
        });
        if (!compiled.ok) return { outcome: "CONFLICTS" as const, conflicts: JSON.parse(JSON.stringify(compiled.conflicts)) };
        if (compiled.params.debt && context.founders !== undefined && context.founders !== 1) throw new Refusal("REQUEST_INVALID", { field: "debt" });
        const votersHash = createHash("sha256").update(compiled.params.members.join(",")).digest("hex");
        await client.query("DELETE FROM mandates WHERE group_id = $1 AND version >= $2 AND state IN ('DRAFT','EXPIRED','SUPERSEDED')", [groupId, version]);
        const inserted = await client.query<MandateRow>(
          `INSERT INTO mandates (group_id, version, hash, state, params, terms, voters_hash) VALUES ($1, $2, $3, 'DRAFT', $4::jsonb, $5::jsonb, $6)
           RETURNING group_id, version, hash, state, params, terms, created_at`,
          [groupId, compiled.params.version, compiled.hash, JSON.stringify(paramsToDto(compiled.params)), JSON.stringify(compiled.terms), votersHash],
        );
        return { outcome: "CANDIDATE" as const, mandate: toMandate(inserted.rows[0]!) };
      });
    },

    async approvalRequest(userId, mandateHash) {
      const row = await memberMandate(userId, mandateHash);
      // Only a proposal confirmed on chain can be approved.
      if (row.state !== "AWAITING_APPROVAL") throw new Refusal("MANDATE_NOT_OPEN");
      const params = paramsFromDto(row.params);
      if (encodeParams(params).hash !== row.hash) throw new Error("stored mandate params do not match their hash");
      if (params.approvalDeadline <= BigInt(Math.floor(Date.now() / 1000))) throw new Refusal("APPROVAL_EXPIRED");
      const { mandate, account } = await addresses(userId, row.group_id);
      return {
        kind: "MANDATE_APPROVAL", groupId: row.group_id,
        invocation: {
          contract: mandate, function: "approve", subInvocations: [],
          args: [{ name: "member", type: "address", value: account }, { name: "hash", type: "bytes32", value: row.hash }],
        },
        summary: `Approve as ${account} on mandate contract ${mandate}\n${approvalSummary(params)}`,
      };
    },

    async proposalRequest(userId, mandateHash) {
      const row = await memberMandate(userId, mandateHash);
      if (row.state !== "DRAFT") throw new Refusal("MANDATE_NOT_OPEN");
      const params = paramsFromDto(row.params);
      if (encodeParams(params).hash !== row.hash) throw new Error("stored mandate params do not match their hash");
      if (params.approvalDeadline <= BigInt(Math.floor(Date.now() / 1000))) throw new Refusal("APPROVAL_EXPIRED");
      const { mandate, account } = await addresses(userId, row.group_id);
      return {
        kind: "MANDATE_PROPOSE", groupId: row.group_id,
        invocation: {
          contract: mandate, function: "propose", subInvocations: [],
          args: [{ name: "proposer", type: "address", value: account }, { name: "params", type: "scval", value: paramsToScVal(params).toXdr("base64") }],
        },
        summary: `Propose as ${account} on mandate contract ${mandate}, mandate hash ${row.hash}\n${approvalSummary(params)}`,
      };
    },

    async activationTarget(userId, mandateHash) {
      const row = await memberMandate(userId, mandateHash);
      if (row.state !== "APPROVED") throw new Refusal("MANDATE_NOT_OPEN");
      const { mandate } = await addresses(userId, row.group_id);
      return { groupId: row.group_id, contract: mandate, hash: row.hash };
    },

    pauseRequest: (userId, groupId) => memberCall(userId, groupId, "PAUSE", "pause", "Pause the group. Resuming needs a new mandate approved by every voter."),
    revokeAgentRequest: (userId, groupId) => memberCall(userId, groupId, "AGENT_REVOKE", "revoke_agent", "Revoke the agent's authority."),
  };
}
