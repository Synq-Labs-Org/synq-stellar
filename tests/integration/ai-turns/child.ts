/** A second process running the AI, which is killed when it reaches the point named in `KILL_AT`. */
import { createAssistant } from "../../../apps/api/src/assistant/index.ts";
import { createClaude, CLAUDE_URL } from "../../../apps/api/src/assistant/request.ts";
import { signedBytesCipher } from "../../../packages/ledger/src/index.ts";

const env = process.env as Record<"DATABASE" | "READS" | "BUNDLE" | "PORT_OF_CLAUDE" | "TEXT_KEYS" | "KILL_AT", string>;
const assistant = createAssistant({
  settings: {
    databaseUrl: env.DATABASE, readDatabaseUrl: env.READS, cages: 2, owner: "api-killed", cipher: signedBytesCipher(env.TEXT_KEYS)!,
    claude: createClaude("sk-ant-child", (url, init) => {
      if (url !== CLAUDE_URL) throw new Error("another address");
      return fetch(`http://127.0.0.1:${env.PORT_OF_CLAUDE}/v1/messages`, init);
    }),
  },
  bundle: env.BUNDLE, timing: { tickMs: 50 },
  report: (code) => console.error(code),
  checkpoint: async (point) => {
    if (point !== env.KILL_AT) return;
    // A request that has been handed to the network gets there before the process dies.
    if (point === "SENT") await new Promise((done) => setTimeout(done, 300));
    process.kill(process.pid, "SIGKILL");
    await new Promise(() => {});
  },
});
assistant.start();
setTimeout(() => process.exit(1), 20_000);
