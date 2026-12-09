import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const HOME_DIR = join(
  __dirname,
  '../../../../home/server/db/migrations/tenant',
);
const COPY_DIR = join(__dirname, 'sql');

/** home's tenant migrations that the engine's tests apply, in order. */
export const TEST_MIGRATIONS = [
  '0007_add_llm_configs.sql',
  '0015_flow_versions_agents.sql',
  '0016_agent_runtime.sql',
] as const;

/** home's own file, present only when home is checked out next to this repo. */
export function homeMigrationPath(file: string): string {
  return join(HOME_DIR, file);
}

/** Byte-for-byte copy of home's file, for environments without that checkout. */
export function checkedInMigrationPath(file: string): string {
  return join(COPY_DIR, file);
}

export function readMigration(file: string): string {
  const home = homeMigrationPath(file);
  return readFileSync(
    existsSync(home) ? home : checkedInMigrationPath(file),
    'utf8',
  );
}

export function readFlowVersionsMigration(): string {
  return readMigration('0015_flow_versions_agents.sql');
}
