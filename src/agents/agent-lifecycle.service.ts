import { Injectable } from '@nestjs/common';
import type { ClaimedJob } from '../jobs/job.types';

/**
 * Handles the lifecycle jobs (publish, retire, cleanup) of the agents of a
 * flow version. Runs in the main process: these jobs have no graph definition
 * and never reach a graph worker.
 */
@Injectable()
export class AgentLifecycleService {
  /**
   * Skeleton: no job type is handled yet. Throwing leaves the job `running`,
   * so it is reclaimed once its lease expires instead of being marked
   * completed or failed without any work done.
   */
  process(job: ClaimedJob): Promise<void> {
    return Promise.reject(
      new Error(
        `lifecycle job '${job.id}' of type '${job.type}' in ${job.schemaName} is not implemented yet`,
      ),
    );
  }
}
