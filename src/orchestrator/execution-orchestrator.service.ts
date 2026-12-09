import { Injectable, Logger } from '@nestjs/common';
import { describeCause } from '../common/describe-cause';
import { JobClaimService, type JobLane } from '../jobs/job-claim.service';
import { AgentLifecycleService } from '../agents/agent-lifecycle.service';
import { WorkerRunnerService } from '../worker/worker-runner.service';
import { ProgressPublisherService } from '../progress/progress-publisher.service';
import { TenantRegistryService } from '../tenants/tenant-registry.service';
import { TenantInboxTaskWriter } from '../graph/tenant-inbox-task-writer';
import type { ClaimedJob } from '../jobs/job.types';
import type {
  RunJobInput,
  ResumeJobInput,
  WorkerData,
  WorkerMessage,
} from '../worker/worker-messages.types';

class NoFlowVersionError extends Error {
  constructor() {
    super('agent nodes need a published flow version');
  }
}

@Injectable()
export class ExecutionOrchestratorService {
  private readonly logger = new Logger(ExecutionOrchestratorService.name);
  // One per lane, so work in one lane does not shift the other's turn.
  private readonly cursors: Record<JobLane, number> = {
    runs: 0,
    lifecycle: 0,
  };

  constructor(
    private readonly tenantRegistry: TenantRegistryService,
    private readonly jobClaimService: JobClaimService,
    private readonly workerRunnerService: WorkerRunnerService,
    private readonly progressPublisherService: ProgressPublisherService,
    private readonly inboxTaskWriter: TenantInboxTaskWriter,
    private readonly agentLifecycleService: AgentLifecycleService,
  ) {}

  /**
   * Claims and fully runs one pending run or resume job. Returns false if no
   * tenant had one.
   */
  async processNext(): Promise<boolean> {
    const job = await this.claimFromAnyTenant('runs');
    if (!job) return false;
    await this.processJob(job);
    return true;
  }

  /**
   * Claims and fully handles one lifecycle job (publish, retire, cleanup).
   * Returns false if no tenant had one. The lifecycle service records the
   * outcome itself; a job it could not record is reclaimed after its lease.
   */
  async processNextLifecycle(): Promise<boolean> {
    const job = await this.claimFromAnyTenant('lifecycle');
    if (!job) return false;
    this.logger.log(
      `lifecycle job claimed: id=${job.id} type=${job.type} schema=${job.schemaName} attempts=${job.attempts}`,
    );
    await this.agentLifecycleService.process(job);
    return true;
  }

  /**
   * Round-robins across tenants (starting from the schema after the one that
   * yielded work last time) so no single tenant can starve the others under
   * sustained load. A tenant whose claim fails (e.g. a schema missing a
   * migration) is logged and skipped, so it cannot stop the lane for the rest.
   */
  private async claimFromAnyTenant(lane: JobLane): Promise<ClaimedJob | null> {
    const schemas = await this.tenantRegistry.listTenantSchemas();

    const start = this.cursors[lane];
    for (let offset = 0; offset < schemas.length; offset++) {
      const index = (start + offset) % schemas.length;
      const schemaName = schemas[index];
      const next = (index + 1) % schemas.length;
      try {
        const job = await this.jobClaimService.claimNext(schemaName, lane);
        if (job) {
          this.cursors[lane] = next;
          return job;
        }
      } catch (err) {
        this.cursors[lane] = next;
        this.logger.error(
          `claim failed: lane=${lane} schema=${schemaName}: ${err instanceof Error ? err.message : String(err)}${describeCause(err)}`,
          err instanceof Error ? err.stack : undefined,
        );
      }
    }

    return null;
  }

  private async processJob(job: ClaimedJob): Promise<void> {
    let workerInput: WorkerData;
    try {
      workerInput = await this.buildWorkerInput(job);
    } catch (err) {
      // Runs are never retried or reclaimed: a run the engine cannot start
      // is a failed run, whatever the reason, never one left `running`. A
      // lifecycle job in this lane is a programming error and still rejects.
      if (job.type !== 'run' && job.type !== 'resume') throw err;
      const message = err instanceof Error ? err.message : String(err);
      await this.progressPublisherService.publish(job.id, {
        kind: 'error',
        message,
      });
      await this.jobClaimService.fail(job.schemaName, job.id, message);
      return;
    }
    let alreadyResolved = false;

    try {
      for await (const message of this.workerRunnerService.run(workerInput)) {
        await this.progressPublisherService.publish(job.id, message);

        if (message.kind === 'error') {
          alreadyResolved = true;
          await this.jobClaimService.fail(
            job.schemaName,
            job.id,
            message.message,
          );
          return;
        }

        if (message.kind === 'waiting_for_input') {
          alreadyResolved = true;
          await this.inboxTaskWriter.createTask({
            schemaName: job.schemaName,
            runId: job.runId ?? job.id,
            nodeId: message.nodeId,
            prompt: message.prompt,
            fields: message.fields,
            assigneeUserId: this.resolveAssignee(message, job),
          });
          await this.jobClaimService.markWaiting(
            job.schemaName,
            job.id,
            job.runId ?? job.id,
          );
          return;
        }
      }
      await this.jobClaimService.complete(job.schemaName, job.id);
    } catch (err) {
      if (alreadyResolved) {
        // The job already reached a terminal outcome above; jobClaimService
        // itself is what threw here. Don't publish a second NOTIFY or
        // overwrite that outcome with this unrelated write error - surface
        // it by letting the promise reject.
        throw err;
      }

      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.progressPublisherService.publish(job.id, {
        kind: 'error',
        message: errorMessage,
      });
      await this.jobClaimService.fail(job.schemaName, job.id, errorMessage);
    }
  }

  /**
   * What the main thread needs to run Agent steps. The flow version is read
   * only for a definition with an Agent node, so a tenant that has not been
   * migrated for agents still runs its other flows.
   */
  private async jobContext(
    job: ClaimedJob,
    definition: RunJobInput['definition'],
  ): Promise<{ jobId: string; graphId: string; graphVersion: number | null }> {
    const hasAgents = definition.nodes.some((n) => n.type === 'agent');
    const graphVersion = hasAgents
      ? await this.jobClaimService.graphVersionOf(job.schemaName, job.id)
      : null;
    if (hasAgents && graphVersion === null) {
      throw new NoFlowVersionError();
    }
    return { jobId: job.id, graphId: job.graphId, graphVersion };
  }

  private resolveAssignee(
    message: Extract<WorkerMessage, { kind: 'waiting_for_input' }>,
    job: ClaimedJob,
  ): string {
    if (message.assigneeMode === 'specific_user') {
      if (!message.assigneeUserId) {
        throw new Error(
          `form node '${message.nodeId}' is assigneeMode 'specific_user' but has no assigneeUserId`,
        );
      }
      return message.assigneeUserId;
    }
    return job.userId;
  }

  private async buildWorkerInput(job: ClaimedJob): Promise<WorkerData> {
    const runId = job.runId ?? job.id;
    if (job.type === 'run') {
      const { definition, input } = job.input as RunJobInput;
      return {
        kind: 'start',
        runId,
        schemaName: job.schemaName,
        ...(await this.jobContext(job, definition)),
        definition,
        input,
      };
    }
    if (job.type !== 'resume') {
      throw new Error(`job '${job.id}' of type '${job.type}' is not a run`);
    }
    const { definition, resumeValues } = job.input as ResumeJobInput;
    return {
      kind: 'resume',
      runId,
      schemaName: job.schemaName,
      ...(await this.jobContext(job, definition)),
      definition,
      resumeValues,
    };
  }
}
