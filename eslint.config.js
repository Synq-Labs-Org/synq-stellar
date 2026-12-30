import tseslint from "typescript-eslint";
const forbid = (files, group, message) => ({ files, rules: { "no-restricted-imports": ["error", { patterns: [{ group, message }] }] } });
// The programs that hold keys load no agent framework. A rule of its own: the no-restricted-imports blocks below would
// replace each other on the same file, and that rule does not see import().
const agentFramework = {
  files: ["**/*.{ts,tsx,js,mjs,cjs}"],
  ignores: ["packages/agent-runtime/**", "workers/research/**"],
  rules: { "no-restricted-syntax": ["error", {
    selector: ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression) > Literal[value=/^(@mastra\\u002F|mastra($|\\u002F))/]",
    message: "only packages/agent-runtime and workers/research may import Mastra",
  }] },
};
export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/storybook-static/**", "contracts/**", "docs/**", "privacy/artifacts/**", "privacy/**/target/**", ".tools/**", ".secrets/**"] },
  ...tseslint.configs.recommended,
  agentFramework,
  forbid(["packages/domain/src/**"], ["@sync-stellar/*", "@stellar/*", "pg", "fastify", "viem"], "domain is pure and imports no provider"),
  forbid(["plugins/*/src/**"], ["@sync-stellar/*", "!@sync-stellar/domain", "!@sync-stellar/plugin-sdk", "!@sync-stellar/chain-stellar"], "plugins depend on domain, plugin-sdk and chain-stellar only"),
  forbid(["packages/kernel/src/**"], ["@sync-stellar/agent-runtime", "@sync-stellar/conversation", "@sync-stellar/intelligence"], "the kernel must not import model or chat code"),
  // Direct imports only; tests/security/agent-imports.test.ts follows the indirect ones.
  forbid(["packages/agent-runtime/src/**", "packages/supervisor/src/**"], ["@sync-stellar/execution-worker", "@sync-stellar/signer", "@sync-stellar/chain-stellar", "@sync-stellar/sponsor", "@sync-stellar/payments", "@sync-stellar/identity", "@stellar/*"], "the agent runtime and supervisor cannot reach signing or submission"),
  forbid(["packages/payments/src/**"], ["@sync-stellar/agent-runtime", "@sync-stellar/conversation", "@sync-stellar/intelligence", "@sync-stellar/kernel", "@sync-stellar/execution-worker", "@sync-stellar/signer"], "no model, chat or agent code takes part in a person's payment"),
  forbid(["packages/conversation/src/**", "apps/**"], ["@sync-stellar/execution-worker", "@sync-stellar/signer"], "no signing access outside the execution worker"),
);
