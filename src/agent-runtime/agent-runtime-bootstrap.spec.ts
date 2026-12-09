import type { EngineConfig } from '../config/config';
import { startAgentRuntime } from './agent-runtime-bootstrap';
import type { ContainerLauncherPort } from './launcher/container-launcher';

const config = (agent: boolean) =>
  ({
    agent: agent ? { instance: 'engine-a' } : null,
  }) as unknown as EngineConfig;

describe('startAgentRuntime', () => {
  it('touches neither the lock nor the launcher when agent nodes are off', async () => {
    const acquire = jest.fn();
    const launcher = { removeLeftovers: jest.fn() };
    await startAgentRuntime(
      config(false),
      launcher as unknown as ContainerLauncherPort,
      acquire,
    );
    expect(acquire).not.toHaveBeenCalled();
    expect(launcher.removeLeftovers.mock.calls).toHaveLength(0);
  });

  it('takes the lock first, then removes leftovers', async () => {
    const order: string[] = [];
    const acquire = jest.fn(() => {
      order.push('lock');
      return Promise.resolve({ release: () => undefined });
    });
    const launcher = {
      removeLeftovers: () => {
        order.push('leftovers');
        return Promise.resolve();
      },
    };
    await startAgentRuntime(
      config(true),
      launcher as unknown as ContainerLauncherPort,
      acquire,
    );
    expect(order).toEqual(['lock', 'leftovers']);
    expect(acquire).toHaveBeenCalledWith('engine-a');
  });

  it('fails start-up, naming the instance, when the lock is taken, and removes nothing', async () => {
    const acquire = jest.fn(() =>
      Promise.reject(
        new Error(
          'Another flow-engine already runs as "engine-a" on this server',
        ),
      ),
    );
    const launcher = { removeLeftovers: jest.fn() };
    await expect(
      startAgentRuntime(
        config(true),
        launcher as unknown as ContainerLauncherPort,
        acquire,
      ),
    ).rejects.toThrow('engine-a');
    expect(launcher.removeLeftovers.mock.calls).toHaveLength(0);
  });
});
