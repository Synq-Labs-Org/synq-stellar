/**
 * The tools as the running server has them: the ports the routes use, made the same way. Built only when the AI is on.
 */
import { createEventHub, listPeople } from "@sync-stellar/conversation";
import { createMarks } from "@sync-stellar/assistant/postgres";
import * as passages from "@sync-stellar/assistant/knowledge";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import type { Pool } from "pg";
import { conversationPort } from "../../adapters/conversation.ts";
import { mandatePort } from "../../adapters/mandate.ts";
import { openIntents } from "../../open-intents.ts";
import type { DeploymentPort, Ports } from "../../ports.ts";
import { capabilityList } from "../../server.ts";
import { unavailableDeployment } from "../../unavailable.ts";
import { marketRecords } from "../market-records.ts";
import { lendingReader } from "../pool.ts";
import { createPoolReaders } from "../pools.ts";
import type { ToolPort } from "../port.ts";
import { createDraftStore } from "../drafts/store.ts";
import { createTools } from "./index.ts";

/** `client` reads the reviewed lending pool's own figures; without one they are not known. */
export function composeTools(pool: Pool, composed: { readonly ports: Partial<Ports>; readonly deployment?: DeploymentPort | undefined }, client?: ChainClient): ToolPort {
  const given = composed.ports;
  const conversation = given.conversation ?? conversationPort(pool, createEventHub(pool), given.standing);
  return createTools({
    ports: { ...given, conversation, mandate: given.mandate ?? mandatePort(pool, conversation, composed.deployment ?? unavailableDeployment) },
    people: (userId) => listPeople(pool, userId),
    openIntents: (userId, page) => openIntents(pool, userId, page),
    capabilities: given.capabilities?.list ?? capabilityList(pool, given, composed.deployment),
    passages,
    records: marketRecords(pool),
    drafts: createDraftStore(pool),
    marks: createMarks(pool),
    ...(client ? { lending: lendingReader(client), pools: createPoolReaders(client) } : {}),
  });
}
