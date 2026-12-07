import { existsSync, readFileSync } from 'node:fs';
import { CHECKED_IN_MIGRATION, HOME_MIGRATION } from './migration-sql';

const itWithHome = existsSync(HOME_MIGRATION) ? it : it.skip;

describe('checked-in copy of home migration 0015', () => {
  itWithHome('matches the migration in the sibling home checkout', () => {
    expect(readFileSync(CHECKED_IN_MIGRATION, 'utf8')).toBe(
      readFileSync(HOME_MIGRATION, 'utf8'),
    );
  });
});
