import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE_NAME = '0015_flow_versions_agents.sql';

/** home's own tenant migration, present only when home is checked out next to this repo. */
export const HOME_MIGRATION = join(
  __dirname,
  '../../../../home/server/db/migrations/tenant',
  FILE_NAME,
);

/** Byte-for-byte copy of HOME_MIGRATION, for environments without that checkout. */
export const CHECKED_IN_MIGRATION = join(__dirname, 'sql', FILE_NAME);

export function readFlowVersionsMigration(): string {
  const path = existsSync(HOME_MIGRATION)
    ? HOME_MIGRATION
    : CHECKED_IN_MIGRATION;
  return readFileSync(path, 'utf8');
}
