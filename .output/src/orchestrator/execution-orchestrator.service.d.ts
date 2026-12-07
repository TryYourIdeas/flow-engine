import { JobClaimService } from '../jobs/job-claim.service';
import { AgentLifecycleService } from '../agents/agent-lifecycle.service';
import { WorkerRunnerService } from '../worker/worker-runner.service';
import { ProgressPublisherService } from '../progress/progress-publisher.service';
import { TenantRegistryService } from '../tenants/tenant-registry.service';
import { TenantInboxTaskWriter } from '../graph/tenant-inbox-task-writer';
export declare class ExecutionOrchestratorService {
    private readonly tenantRegistry;
    private readonly jobClaimService;
    private readonly workerRunnerService;
    private readonly progressPublisherService;
    private readonly inboxTaskWriter;
    private readonly agentLifecycleService;
    private readonly logger;
    private readonly cursors;
    constructor(tenantRegistry: TenantRegistryService, jobClaimService: JobClaimService, workerRunnerService: WorkerRunnerService, progressPublisherService: ProgressPublisherService, inboxTaskWriter: TenantInboxTaskWriter, agentLifecycleService: AgentLifecycleService);
    processNext(): Promise<boolean>;
    processNextLifecycle(): Promise<boolean>;
    private claimFromAnyTenant;
    private processJob;
    private resolveAssignee;
    private buildWorkerInput;
}
