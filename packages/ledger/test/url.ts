/**
 * Default address of the throwaway Postgres used by tests only (`sync-tests-postgres` on port 55440).
 * It holds only disposable data and keeps a known password so tests run without a secret file.
 * Never point this at the app's database on port 55439.
 */
export const DEFAULT_TEST_DATABASE_URL = "postgres://sync:local-dev-only@127.0.0.1:55440/sync_stellar";

export function testDatabaseUrl(): string {
  return process.env.SYNC_TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
}
