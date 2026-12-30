export { factForModelSchema, hasHiddenInText, messagesSchema, type Message } from "../../src/shapes/index.ts";
export const requestBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;
