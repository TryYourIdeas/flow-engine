import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// agent-container/ is a separate package nested here. If the engine's build picked it up, dist/ would change shape and
// the deployed entry point (dist/src/main.js) with it.
describe('agent-container isolation', () => {
  const root = join(__dirname, '..', '..');

  it.each(['tsconfig.json', 'tsconfig.build.json'])(
    '%s excludes agent-container',
    (file) => {
      const config = JSON.parse(readFileSync(join(root, file), 'utf-8')) as {
        exclude?: string[];
      };
      expect(config.exclude).toContain('agent-container');
    },
  );
});
