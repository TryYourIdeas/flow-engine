import { createServer, type Server } from 'node:net';

export interface InstanceLock {
  release(): void;
}

/**
 * Takes the lock for an engine instance name: one process per name on a
 * server. The lock is a listening Linux abstract unix socket, which the
 * operating system frees when the process ends, however it ends. Rejects when
 * the name is already held.
 */
export function acquireInstanceLock(instance: string): Promise<InstanceLock> {
  return new Promise((resolve, reject) => {
    const server: Server = createServer();
    server.once('error', (error: NodeJS.ErrnoException) => {
      reject(
        new Error(
          error.code === 'EADDRINUSE'
            ? `Another flow-engine already runs as "${instance}" on this server: give each engine its own AGENT_ENGINE_INSTANCE`
            : `Could not take the lock for "${instance}": ${error.code ?? 'error'}`,
        ),
      );
    });
    server.listen({ path: `\0flow-engine-${instance}` }, () => {
      // The lock must not keep the process alive on its own.
      server.unref();
      resolve({ release: () => void server.close() });
    });
  });
}
