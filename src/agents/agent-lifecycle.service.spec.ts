import { Logger } from '@nestjs/common';
import {
  AgentLifecycleService,
  retryDelaySeconds,
} from './agent-lifecycle.service';
import type { TenantDbFactory } from '../db/tenantDb';
import type { IamRegistrarClient } from '../iam/registrar-client';
import { AgentSigner } from '../agent-runtime/agent-signer';
import type { ClaimedJob } from '../jobs/job.types';
import type { TenantRegistryService } from '../tenants/tenant-registry.service';

// What does not need a database; behaviour is in the integration spec.

describe('AgentLifecycleService', () => {
  const client = {
    registerAgent: jest.fn(),
    getAgent: jest.fn(),
    setApplications: jest.fn(),
    revokeKey: jest.fn(),
    removeAgent: jest.fn(),
  };
  const config = {
    agentKeyMasterSecret: Buffer.alloc(32, 1),
    tenantSecretKey: Buffer.alloc(32, 2),
    lifecycleMaxAttempts: 6,
    lifecycleRetireMaxAttempts: 150,
  };
  const job: ClaimedJob = {
    id: 'job-1',
    type: 'publish',
    schemaName: 'tenant_x',
    graphId: 'g',
    userId: 'u',
    runId: null,
    attempts: 0,
    input: { graphId: 'g', version: 1 },
  };

  afterEach(() => jest.restoreAllMocks());

  it('backs off exponentially up to ten minutes', () => {
    expect([1, 2, 3, 4, 5, 20].map(retryDelaySeconds)).toEqual([
      60, 120, 240, 480, 600, 600,
    ]);
  });

  it('logs and swallows a database failure, leaving the job to its lease', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const factory = {
      getTenantDb: () => {
        throw new Error('connection refused');
      },
    } as unknown as TenantDbFactory;
    const service = new AgentLifecycleService(
      factory,
      {} as TenantRegistryService,
      client as unknown as IamRegistrarClient,
      new AgentSigner(config.agentKeyMasterSecret),
      config,
    );

    await expect(service.process(job)).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('connection refused'),
      expect.any(String),
    );
    for (const call of Object.values(client)) {
      expect(call).not.toHaveBeenCalled();
    }
  });
});
