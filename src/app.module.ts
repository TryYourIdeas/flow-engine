import {
  Inject,
  Logger,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { describeCause } from './common/describe-cause';
import { ENGINE_CONFIG, loadConfig, type EngineConfig } from './config/config';
import { createDb } from './db/client';
import { TenantDbFactory } from './db/tenantDb';
import { TenantRegistryService } from './tenants/tenant-registry.service';
import { JobClaimService } from './jobs/job-claim.service';
import { WorkerRunnerService } from './worker/worker-runner.service';
import { ProgressPublisherService } from './progress/progress-publisher.service';
import { TenantInboxTaskWriter } from './graph/tenant-inbox-task-writer';
import { ExecutionOrchestratorService } from './orchestrator/execution-orchestrator.service';
import { AgentLifecycleService } from './agents/agent-lifecycle.service';
import { IamRegistrarClient } from './iam/registrar-client';
import { AgentSigner } from './agent-runtime/agent-signer';
import { AgentStepService } from './agent-runtime/agent-step.service';
import { startAgentRuntime } from './agent-runtime/agent-runtime-bootstrap';
import {
  ContainerLauncher,
  LauncherError,
  type ContainerLauncherPort,
} from './agent-runtime/launcher/container-launcher';
import { HeartbeatService } from './health/heartbeat.service';
import { HealthController } from './health/health.controller';

// The same Postgres instance/database home uses (per home's
// docs/architecture/ADR/0008-shared-multi-tenant-database-for-flow-engine.md)
// - `db`/`pool` here are only used for the public.tenants registry and
// pg_notify progress publishing; all job/inbox_tasks reads and writes go
// through TenantDbFactory's per-tenant-schema connections instead.
const connectionString =
  process.env.DATABASE_URL ??
  'postgres://flow_engine:flow_engine@localhost:5433/flow_engine';
const { db, pool } = createDb(connectionString);
const tenantDbFactory = new TenantDbFactory(connectionString);

@Module({
  controllers: [HealthController],
  providers: [
    { provide: ENGINE_CONFIG, useFactory: () => loadConfig() },
    {
      provide: TenantRegistryService,
      useFactory: () => new TenantRegistryService(db),
    },
    {
      provide: JobClaimService,
      useFactory: () => new JobClaimService(tenantDbFactory),
    },
    {
      provide: ContainerLauncher,
      useFactory: (config: EngineConfig): ContainerLauncherPort =>
        config.agent
          ? new ContainerLauncher(config.agent)
          : {
              start: () =>
                Promise.reject(
                  new LauncherError('agent nodes are not enabled'),
                ),
              stop: () => Promise.resolve(),
              removeLeftovers: () => Promise.resolve(),
            },
      inject: [ENGINE_CONFIG],
    },
    {
      provide: AgentStepService,
      useFactory: (
        config: EngineConfig,
        registry: TenantRegistryService,
        signer: AgentSigner,
        launcher: ContainerLauncherPort,
      ) =>
        new AgentStepService({
          config,
          tenantDb: tenantDbFactory,
          registry,
          signer,
          launcher,
        }),
      inject: [
        ENGINE_CONFIG,
        TenantRegistryService,
        AgentSigner,
        ContainerLauncher,
      ],
    },
    {
      provide: WorkerRunnerService,
      useFactory: (steps: AgentStepService) => new WorkerRunnerService(steps),
      inject: [AgentStepService],
    },
    {
      provide: ProgressPublisherService,
      useFactory: () => new ProgressPublisherService(pool),
    },
    {
      provide: TenantInboxTaskWriter,
      useFactory: () => new TenantInboxTaskWriter(tenantDbFactory),
    },
    {
      provide: IamRegistrarClient,
      useFactory: (config: EngineConfig) => new IamRegistrarClient(config),
      inject: [ENGINE_CONFIG],
    },
    {
      provide: AgentSigner,
      useFactory: (config: EngineConfig) => AgentSigner.fromConfig(config),
      inject: [ENGINE_CONFIG],
    },
    {
      provide: AgentLifecycleService,
      useFactory: (
        registry: TenantRegistryService,
        iam: IamRegistrarClient,
        signer: AgentSigner,
        config: EngineConfig,
      ) =>
        new AgentLifecycleService(
          tenantDbFactory,
          registry,
          iam,
          signer,
          config,
        ),
      inject: [
        TenantRegistryService,
        IamRegistrarClient,
        AgentSigner,
        ENGINE_CONFIG,
      ],
    },
    ExecutionOrchestratorService,
    HeartbeatService,
  ],
})
export class AppModule implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AppModule.name);
  private stopping = false;

  private instanceLock: { release(): void } | null = null;

  constructor(
    private readonly orchestrator: ExecutionOrchestratorService,
    @Inject(ENGINE_CONFIG) private readonly config: EngineConfig,
    @Inject(ContainerLauncher) private readonly launcher: ContainerLauncherPort,
    private readonly workerRunner: WorkerRunnerService,
  ) {}

  // Two independent loops: a lifecycle job waiting on a slow iam must not
  // delay anyone's runs.
  async onModuleInit() {
    // Throws when another engine holds this instance name: start-up fails.
    this.instanceLock = await startAgentRuntime(this.config, this.launcher);
    void this.pollLoop('poll loop', () => this.orchestrator.processNext());
    void this.pollLoop('lifecycle loop', () =>
      this.orchestrator.processNextLifecycle(),
    );
  }

  async onModuleDestroy() {
    this.stopping = true;
    // Running steps stop and remove their containers before the lock is
    // released and the database closed.
    await this.workerRunner.shutdown();
    this.instanceLock?.release();
    await pool.end();
    await tenantDbFactory.closeAll();
  }

  private async pollLoop(name: string, processOne: () => Promise<boolean>) {
    while (!this.stopping) {
      let ran = false;
      try {
        ran = await processOne();
      } catch (err) {
        this.logger.error(
          `${name} iteration failed: ${err instanceof Error ? err.message : String(err)}${describeCause(err)}`,
          err instanceof Error ? err.stack : undefined,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, ran ? 0 : 1000));
    }
  }
}
