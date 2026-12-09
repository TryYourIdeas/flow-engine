// Runs scripts/check-agent-network.sh against the local Docker, which has no
// firewall rules for agent networks: the script must fail, and name the server
// and the database. The lines that depend on the machine (metadata service,
// public address, name resolution) are not asserted.
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { once } from 'node:events';

const IMAGE = process.env.AGENT_TEST_IMAGE ?? 'agent-container:compose-test';
const SCRIPT = join(__dirname, '../../scripts/check-agent-network.sh');

function dockerAvailable(): boolean {
  try {
    execFileSync('docker', ['version'], { stdio: 'ignore' });
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const available = dockerAvailable();
if (!available) {
  console.warn(
    `check-agent-network: skipped, Docker or image ${IMAGE} is not available`,
  );
}

(available ? describe : describe.skip)('check-agent-network.sh', () => {
  it('is valid bash', () => {
    expect(spawnSync('bash', ['-n', SCRIPT]).status).toBe(0);
  });

  it('refuses a wrong call', () => {
    expect(spawnSync('bash', [SCRIPT]).status).toBe(2);
    expect(spawnSync('bash', [SCRIPT, IMAGE, 'no-port']).status).toBe(2);
  });

  it('fails, and says so, when the database name does not resolve', () => {
    const result = spawnSync(
      'bash',
      [SCRIPT, IMAGE, 'db.does-not-exist.invalid:5432'],
      {
        encoding: 'utf-8',
        timeout: 120_000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('FAIL database could not be tested');
    expect(result.stdout).not.toContain('PASS database');
  }, 150_000);

  it('fails, naming the server and the database, where nothing blocks a container, and leaves nothing behind', async () => {
    const database = createServer((c) => c.end()).listen(0, '0.0.0.0');
    await once(database, 'listening');
    const port = (database.address() as { port: number }).port;
    const gateway = execFileSync(
      'docker',
      [
        'network',
        'inspect',
        'bridge',
        '--format',
        '{{(index .IPAM.Config 0).Gateway}}',
      ],
      { encoding: 'utf-8' },
    ).trim();
    try {
      const result = spawnSync('bash', [SCRIPT, IMAGE, `${gateway}:${port}`], {
        encoding: 'utf-8',
        timeout: 120_000,
      });
      expect(result.status).not.toBe(0);
      const lines = result.stdout.split('\n');
      expect(lines).toContain('FAIL server is reachable from a container');
      expect(lines).toContain('FAIL database is reachable from a container');
      expect(lines).toContain('PASS the server reaches a container');
      const leftover = execFileSync(
        'docker',
        [
          'network',
          'ls',
          '-q',
          '--filter',
          'label=tryyourideas.flow-engine.check=1',
        ],
        { encoding: 'utf-8' },
      ).trim();
      expect(leftover).toBe('');
    } finally {
      database.close();
    }
  }, 150_000);
});
