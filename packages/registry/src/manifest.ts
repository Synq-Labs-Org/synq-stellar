import { StrKey } from "@stellar/stellar-sdk";
import { Refusal, TESTNET_PASSPHRASE, testnetDescriptor } from "@sync-stellar/domain";
import { z } from "zod";

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

const contractSchema = z.strictObject({
  role: z.string().min(1),
  address: z.string().regex(/^C[A-Z2-7]{55}$/),
  /** null only for a Stellar Asset Contract. */
  wasmHash: hex32.nullable(),
  /** "native" or "CODE:ISSUER" for a Stellar Asset Contract, otherwise null. */
  asset: z.string().regex(/^(native|[A-Za-z0-9]{1,12}:G[A-Z2-7]{55})$/).nullable(),
  status: z.enum(["PINNED", "BLOCKED_PROVIDER", "NOT_RUN"]),
  source: z.url(),
  /** The ledger this contract was deployed at, where recorded. It is what makes a testnet reset visible. */
  deployedLedger: z.number().int().positive().optional(),
});

export const manifestSchema = z.strictObject({
  $schema: z.string().optional(),
  schemaVersion: z.literal(1),
  network: z.strictObject({ passphrase: z.literal(TESTNET_PASSPHRASE), networkId: hex32 }),
  plugins: z.array(z.strictObject({ pluginId: z.string().min(1), contracts: z.array(contractSchema).min(1) })),
});

export type Manifest = z.infer<typeof manifestSchema>;
export type ManifestContract = Manifest["plugins"][number]["contracts"][number];

export function parseManifest(input: unknown): Manifest {
  const result = manifestSchema.safeParse(input);
  if (!result.success) throw new Refusal("MANIFEST_INVALID", { paths: result.error.issues.map((i) => i.path.join(".")).join(",") });
  const manifest = result.data;
  if (manifest.network.networkId !== testnetDescriptor("https://localhost").networkId) throw new Refusal("NETWORK_MISMATCH", { profile: "TESTNET" });
  const plugins = new Set<string>();
  for (const plugin of manifest.plugins) {
    if (plugins.has(plugin.pluginId)) throw new Refusal("MANIFEST_INVALID", { paths: `duplicate plugin ${plugin.pluginId}` });
    plugins.add(plugin.pluginId);
    const roles = new Set<string>();
    for (const c of plugin.contracts) {
      const sac = c.wasmHash === null;
      if (roles.has(c.role) || !StrKey.isValidContract(c.address) || sac !== (c.asset !== null)) {
        throw new Refusal("MANIFEST_INVALID", { paths: `${plugin.pluginId}.${c.role}` });
      }
      roles.add(c.role);
    }
  }
  return manifest;
}
