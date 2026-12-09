import { existsSync, readFileSync } from 'node:fs';
import {
  TEST_MIGRATIONS,
  checkedInMigrationPath,
  homeMigrationPath,
} from './migration-sql';

describe('checked-in copies of home migrations', () => {
  it.each(TEST_MIGRATIONS)('%s exists in the copy folder', (file) => {
    expect(existsSync(checkedInMigrationPath(file))).toBe(true);
  });

  it.each(TEST_MIGRATIONS)(
    "%s equals home's file when home is checked out next to this repo",
    (file) => {
      if (!existsSync(homeMigrationPath(file))) return;
      expect(readFileSync(checkedInMigrationPath(file), 'utf8')).toBe(
        readFileSync(homeMigrationPath(file), 'utf8'),
      );
    },
  );
});
