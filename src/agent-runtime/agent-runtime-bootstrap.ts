import type { EngineConfig } from '../config/config';
import {
  acquireInstanceLock,
  type InstanceLock,
} from './launcher/instance-lock';
import type { ContainerLauncherPort } from './launcher/container-launcher';

/**
 * Start-up for agent nodes: when they are enabled, take the instance lock (so
 * no second engine with the same name removes this one's containers), then
 * remove what a previous process of this instance left behind. Returns the
 * lock, or null when agent nodes are off, in which case nothing is touched.
 */
export async function startAgentRuntime(
  config: EngineConfig,
  launcher: ContainerLauncherPort,
  acquire: (instance: string) => Promise<InstanceLock> = acquireInstanceLock,
): Promise<InstanceLock | null> {
  if (!config.agent) return null;
  const lock = await acquire(config.agent.instance);
  await launcher.removeLeftovers();
  return lock;
}
