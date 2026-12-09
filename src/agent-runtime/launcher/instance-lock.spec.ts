import { spawn } from 'node:child_process';
import { acquireInstanceLock } from './instance-lock';

const name = () => `lock-test-${Math.random().toString(36).slice(2, 10)}`;

describe('acquireInstanceLock', () => {
  it('refuses a name that is already held, naming it, and allows it after release', async () => {
    const instance = name();
    const first = await acquireInstanceLock(instance);
    await expect(acquireInstanceLock(instance)).rejects.toThrow(instance);
    first.release();
    const again = await acquireInstanceLock(instance);
    again.release();
  });

  it('lets different names coexist', async () => {
    const a = await acquireInstanceLock(name());
    const b = await acquireInstanceLock(name());
    a.release();
    b.release();
  });

  it('is freed when the process holding it is killed', async () => {
    const instance = name();
    const child = spawn(
      process.execPath,
      [
        '-e',
        `require('node:net').createServer().listen({ path: '\\0flow-engine-${instance}' }, () => console.log('held')); setInterval(() => {}, 1000)`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    await new Promise<void>((resolve) =>
      child.stdout.once('data', () => resolve()),
    );
    await expect(acquireInstanceLock(instance)).rejects.toThrow(instance);
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => resolve()),
    );
    child.kill('SIGKILL');
    await exited;
    const after = await acquireInstanceLock(instance);
    after.release();
  });
});
