/**
 * The failure paths of the harness's Postgres container, against a stand-in
 * `docker` command: no container is started and nothing is connected to.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Workspace, freePort, startPostgres } from './support/harness';

describe('startPostgres', () => {
  const originalPath = process.env.PATH;
  let dir: string;
  let workspace: Workspace;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-e2e-docker-'));
    workspace = new Workspace();
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workspace.dir, { recursive: true, force: true });
  });

  /** A `docker` that records its subcommands and answers as given. */
  function fakeDocker(answers: { run?: string; port: string }) {
    const calls = path.join(dir, 'calls');
    fs.writeFileSync(
      path.join(dir, 'docker'),
      `#!/bin/sh
echo "$1" >> '${calls}'
case "$1" in
  run) ${answers.run ?? 'exit 0'} ;;
  port) ${answers.port} ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${dir}:${originalPath}`;
    return () => fs.readFileSync(calls, 'utf8').trim().split('\n');
  }

  it.each([
    ['fails', "echo '127.0.0.1:40000'; exit 1"],
    ['prints nothing', 'exit 0'],
    ['prints no port number', "echo '127.0.0.1:'"],
    ['prints a port out of range', "echo '127.0.0.1:70000'"],
    ['prints a non-loopback address', "echo '0.0.0.0:40000'"],
  ])(
    'refuses to go on and removes the container when `docker port` %s',
    async (_case, port) => {
      const calls = fakeDocker({ port });

      await expect(startPostgres(workspace, 2_000)).rejects.toThrow(
        /docker port/,
      );

      expect(calls()).toEqual(['run', 'port', 'rm']);
    },
    20_000,
  );

  it('removes the container when Postgres never becomes ready', async () => {
    const calls = fakeDocker({
      port: `echo '127.0.0.1:${await freePort()}'`,
    });

    await expect(startPostgres(workspace, 1_000)).rejects.toThrow(
      /timed out waiting for postgres/,
    );

    expect(calls()).toEqual(['run', 'port', 'rm']);
  }, 20_000);

  it('removes what a failed `docker run` may have created', async () => {
    const calls = fakeDocker({ run: 'exit 125', port: 'exit 0' });

    await expect(startPostgres(workspace, 1_000)).rejects.toThrow(/docker run/);

    expect(calls()).toEqual(['run', 'rm']);
  }, 20_000);
});
