/** The outbox lives in @sync-stellar/ledger so that producers without signing access can queue an action. */
export { actionKeyFor, AGENT_KIND, enqueue, inputsFromJson, readExecution, ticketFromJson, toJson, type ExecutionStatus, type KernelInputs } from "@sync-stellar/ledger";
