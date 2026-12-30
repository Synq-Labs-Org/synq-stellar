/**
 * The one route of a draft. It takes the reference and nothing else; what it answers is read again for the signed-in
 * person, and is "not found" for anybody who did not ask. A GET that changes one thing: an action's draft is used up.
 */
import type { FastifyInstance } from "fastify";
import { Refusal } from "@sync-stellar/domain";
import { assistantDraftSchema } from "@sync-stellar/schemas";
import type { Server } from "../routes.ts";
import type { ToolPort } from "../port.ts";
import type { Opening } from "./open.ts";

export function registerDraftRoutes(app: FastifyInstance, server: Server, tools: ToolPort, opening: Opening): void {
  app.route({
    method: "GET", url: "/v1/assistant/drafts/:ref",
    handler: async (request, response) => {
      const { session } = await server.authenticate(request, response);
      if (!tools.form) throw new Refusal("RESOURCE_NOT_FOUND");
      const { ref } = request.params as { ref: string };
      return response.send(assistantDraftSchema.parse(await tools.form(session.user.id, ref, opening)));
    },
  });
}
