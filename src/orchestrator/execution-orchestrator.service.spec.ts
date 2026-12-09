import { Logger } from '@nestjs/common';
import type { AgentLifecycleService } from '../agents/agent-lifecycle.service';
import { ExecutionOrchestratorService } from './execution-orchestrator.service';
import type { TenantRegistryService } from '../tenants/tenant-registry.service';
import type { JobClaimService, JobLane } from '../jobs/job-claim.service';
import type { WorkerRunnerService } from '../worker/worker-runner.service';
import type { ProgressPublisherService } from '../progress/progress-publisher.service';
import type { TenantInboxTaskWriter } from '../graph/tenant-inbox-task-writer';
import {
  LIFECYCLE_JOB_TYPES,
  type ClaimedJob,
  type JobType,
} from '../jobs/job.types';
import type {
  WorkerData,
  WorkerMessage,
} from '../worker/worker-messages.types';
import type { GraphDefinition } from '../graph/graph-definition.types';

// Unit tests: every collaborator is an in-memory fake, so these run without
// Postgres or a worker thread. The SQL and LISTEN/NOTIFY behavior is covered
// by the *.integration.spec.ts files.

const definition: GraphDefinition = {
  entryNodeId: 'llm-1',
  nodes: [],
  edges: [],
  stateSchema: { fields: [] },
};

class FakeTenantRegistry {
  constructor(public schemas: string[] = []) {}
  listTenantSchemas(): Promise<string[]> {
    return Promise.resolve([...this.schemas]);
  }
}

class FakeJobClaimService {
  pending = new Map<string, ClaimedJob[]>();
  completed: string[] = [];
  failed: Array<{ jobId: string; error: string }> = [];
  waiting: Array<{ jobId: string; runId: string }> = [];
  versionReads: string[] = [];
  version: number | null = 4;

  graphVersionOf(_schemaName: string, jobId: string): Promise<number | null> {
    this.versionReads.push(jobId);
    return Promise.resolve(this.version);
  }

  enqueue(schemaName: string, job: Partial<ClaimedJob> & { id: string }) {
    const queue = this.pending.get(schemaName) ?? [];
    queue.push({
      type: 'run',
      schemaName,
      graphId: 'graph-1',
      userId: 'user-1',
      runId: null,
      attempts: 0,
      input: { definition, input: { input: 'hi' } },
      ...job,
    });
    this.pending.set(schemaName, queue);
  }

  claimNext(schemaName: string, lane: JobLane): Promise<ClaimedJob | null> {
    const queue = this.pending.get(schemaName) ?? [];
    const lifecycle: readonly JobType[] = LIFECYCLE_JOB_TYPES;
    const index = queue.findIndex(
      (job) => lifecycle.includes(job.type) === (lane === 'lifecycle'),
    );
    return Promise.resolve(index < 0 ? null : queue.splice(index, 1)[0]);
  }

  complete(_schemaName: string, jobId: string) {
    this.completed.push(jobId);
  }

  fail(_schemaName: string, jobId: string, error: string) {
    this.failed.push({ jobId, error });
  }

  markWaiting(_schemaName: string, jobId: string, runId: string) {
    this.waiting.push({ jobId, runId });
  }
}

class FakeWorkerRunner {
  calls: WorkerData[] = [];
  // Messages yielded for the next run; an Error instance makes run() throw.
  script: WorkerMessage[] | Error = [{ kind: 'done' }];

  *run(data: WorkerData): Generator<WorkerMessage> {
    this.calls.push(data);
    if (this.script instanceof Error) throw this.script;
    for (const message of this.script) yield message;
  }
}

class FakeLifecycleService {
  processed: ClaimedJob[] = [];
  // Replaced by a test to make process() hang or reject.
  behaviour: () => Promise<void> = () => Promise.resolve();

  process(job: ClaimedJob): Promise<void> {
    this.processed.push(job);
    return this.behaviour();
  }
}

class FakeProgressPublisher {
  published: Array<{ runId: string; message: WorkerMessage }> = [];
  publish(runId: string, message: WorkerMessage) {
    this.published.push({ runId, message });
  }
}

class FakeInboxTaskWriter {
  tasks: Array<Record<string, unknown>> = [];
  createTask(task: Record<string, unknown>) {
    this.tasks.push(task);
  }
}

describe('ExecutionOrchestratorService', () => {
  let registry: FakeTenantRegistry;
  let claims: FakeJobClaimService;
  let runner: FakeWorkerRunner;
  let publisher: FakeProgressPublisher;
  let inbox: FakeInboxTaskWriter;
  let lifecycle: FakeLifecycleService;
  let orchestrator: ExecutionOrchestratorService;

  beforeEach(() => {
    registry = new FakeTenantRegistry(['tenant_a']);
    claims = new FakeJobClaimService();
    runner = new FakeWorkerRunner();
    publisher = new FakeProgressPublisher();
    inbox = new FakeInboxTaskWriter();
    lifecycle = new FakeLifecycleService();
    orchestrator = new ExecutionOrchestratorService(
      registry as unknown as TenantRegistryService,
      claims as unknown as JobClaimService,
      runner as unknown as WorkerRunnerService,
      publisher as unknown as ProgressPublisherService,
      inbox as unknown as TenantInboxTaskWriter,
      lifecycle as unknown as AgentLifecycleService,
    );
  });

  it('returns false when there is no registered tenant', async () => {
    registry.schemas = [];
    expect(await orchestrator.processNext()).toBe(false);
  });

  it('returns false when no registered tenant has a pending job', async () => {
    expect(await orchestrator.processNext()).toBe(false);
    expect(claims.completed).toEqual([]);
  });

  it('runs a start job, publishes its messages and marks it completed', async () => {
    claims.enqueue('tenant_a', { id: 'job-1' });
    runner.script = [
      { kind: 'token', nodeId: 'llm-1', token: 'Hi' },
      { kind: 'done' },
    ];

    expect(await orchestrator.processNext()).toBe(true);

    expect(runner.calls).toEqual([
      {
        kind: 'start',
        runId: 'job-1',
        schemaName: 'tenant_a',
        jobId: 'job-1',
        graphId: 'graph-1',
        graphVersion: null,
        definition,
        input: { input: 'hi' },
      },
    ]);
    expect(claims.versionReads).toEqual([]);
    expect(publisher.published.map((p) => p.message.kind)).toEqual([
      'token',
      'done',
    ]);
    expect(publisher.published.every((p) => p.runId === 'job-1')).toBe(true);
    expect(claims.completed).toEqual(['job-1']);
    expect(claims.failed).toEqual([]);
  });

  it('builds a resume worker input from a resume job', async () => {
    claims.enqueue('tenant_a', {
      id: 'job-2',
      type: 'resume',
      runId: 'run-9',
      input: { definition, resumeValues: { approved: true } },
    });

    await orchestrator.processNext();

    expect(runner.calls).toEqual([
      {
        kind: 'resume',
        runId: 'run-9',
        schemaName: 'tenant_a',
        jobId: 'job-2',
        graphId: 'graph-1',
        graphVersion: null,
        definition,
        resumeValues: { approved: true },
      },
    ]);
    expect(claims.completed).toEqual(['job-2']);
  });

  describe('Agent nodes', () => {
    const withAgent: GraphDefinition = {
      entryNodeId: 'a',
      nodes: [
        { id: 'a', type: 'agent', data: { name: 'a', description: 'd' } },
      ],
      edges: [],
      stateSchema: { fields: [] },
    };

    it.each([
      ['run', { input: { definition: withAgent, input: { input: 'hi' } } }],
      [
        'resume',
        {
          type: 'resume' as const,
          runId: 'run-3',
          input: { definition: withAgent, resumeValues: {} },
        },
      ],
    ])(
      'reads the flow version of a %s job and passes it on',
      async (_n, over) => {
        claims.enqueue('tenant_a', { id: 'job-a', ...over });
        await orchestrator.processNext();
        expect(claims.versionReads).toEqual(['job-a']);
        expect(runner.calls[0]).toMatchObject({
          jobId: 'job-a',
          graphId: 'graph-1',
          graphVersion: 4,
        });
        expect(claims.completed).toEqual(['job-a']);
      },
    );

    it('fails a job without a flow version, without starting the worker', async () => {
      claims.version = null;
      claims.enqueue('tenant_a', {
        id: 'job-b',
        input: { definition: withAgent, input: { input: 'hi' } },
      });
      await orchestrator.processNext();
      expect(runner.calls).toEqual([]);
      expect(claims.failed).toEqual([
        { jobId: 'job-b', error: 'agent nodes need a published flow version' },
      ]);
      expect(publisher.published.map((p) => p.message)).toEqual([
        { kind: 'error', message: 'agent nodes need a published flow version' },
      ]);
    });

    it('fails the job, and does not leave it running, when reading the flow version fails', async () => {
      jest
        .spyOn(claims, 'graphVersionOf')
        .mockRejectedValueOnce(new Error('connection reset'));
      claims.enqueue('tenant_a', {
        id: 'job-d',
        input: { definition: withAgent, input: { input: 'hi' } },
      });
      await orchestrator.processNext();
      expect(runner.calls).toEqual([]);
      expect(claims.failed).toEqual([
        { jobId: 'job-d', error: 'connection reset' },
      ]);
    });

    it('stores the error of the worker unchanged', async () => {
      claims.enqueue('tenant_a', {
        id: 'job-c',
        input: { definition: withAgent, input: { input: 'hi' } },
      });
      runner.script = [
        { kind: 'error', message: 'Agent node "a" failed: x (AGENT_REJECTED)' },
      ];
      await orchestrator.processNext();
      expect(claims.failed).toEqual([
        { jobId: 'job-c', error: 'Agent node "a" failed: x (AGENT_REJECTED)' },
      ]);
    });
  });

  it('fails the job once when the worker emits an error message', async () => {
    claims.enqueue('tenant_a', { id: 'job-3' });
    runner.script = [{ kind: 'error', message: "Unknown entryNodeId 'llm-1'" }];

    expect(await orchestrator.processNext()).toBe(true);

    expect(claims.failed).toEqual([
      { jobId: 'job-3', error: "Unknown entryNodeId 'llm-1'" },
    ]);
    expect(claims.completed).toEqual([]);
  });

  it('creates an inbox task for the launcher and marks the job waiting on a form interrupt', async () => {
    claims.enqueue('tenant_a', { id: 'job-4', userId: 'launcher-1' });
    runner.script = [
      {
        kind: 'waiting_for_input',
        nodeId: 'form-1',
        prompt: 'Approve?',
        fields: [
          {
            key: 'approved',
            label: 'Approved?',
            type: 'boolean',
            required: true,
          },
        ],
        assigneeMode: 'launcher',
      },
    ];

    await orchestrator.processNext();

    expect(inbox.tasks).toEqual([
      {
        schemaName: 'tenant_a',
        runId: 'job-4',
        nodeId: 'form-1',
        prompt: 'Approve?',
        fields: [
          {
            key: 'approved',
            label: 'Approved?',
            type: 'boolean',
            required: true,
          },
        ],
        assigneeUserId: 'launcher-1',
      },
    ]);
    expect(claims.waiting).toEqual([{ jobId: 'job-4', runId: 'job-4' }]);
    expect(claims.completed).toEqual([]);
  });

  it('assigns the inbox task to the specific user when the form asks for one', async () => {
    claims.enqueue('tenant_a', { id: 'job-5' });
    runner.script = [
      {
        kind: 'waiting_for_input',
        nodeId: 'form-1',
        prompt: 'Approve?',
        fields: [],
        assigneeMode: 'specific_user',
        assigneeUserId: 'approver-7',
      },
    ];

    await orchestrator.processNext();

    expect(inbox.tasks[0]).toMatchObject({ assigneeUserId: 'approver-7' });
  });

  it('fails the job with the thrown message when the worker run throws', async () => {
    claims.enqueue('tenant_a', { id: 'job-6' });
    runner.script = new Error('worker crashed');

    expect(await orchestrator.processNext()).toBe(true);

    expect(publisher.published).toEqual([
      { runId: 'job-6', message: { kind: 'error', message: 'worker crashed' } },
    ]);
    expect(claims.failed).toEqual([
      { jobId: 'job-6', error: 'worker crashed' },
    ]);
  });

  it('round-robins across tenants instead of draining one first', async () => {
    registry.schemas = ['tenant_a', 'tenant_b'];
    claims.enqueue('tenant_a', { id: 'a-1' });
    claims.enqueue('tenant_a', { id: 'a-2' });
    claims.enqueue('tenant_b', { id: 'b-1' });

    await orchestrator.processNext();
    await orchestrator.processNext();

    expect(claims.completed).toEqual(['a-1', 'b-1']);
  });

  const lifecycleInput = { graphId: 'graph-1', version: 1 };

  it.each(LIFECYCLE_JOB_TYPES)(
    'dispatches a %s job to the lifecycle service, never to a worker',
    async (type) => {
      claims.enqueue('tenant_a', {
        id: 'job-l',
        type,
        input: lifecycleInput,
      });

      expect(await orchestrator.processNext()).toBe(false);
      expect(await orchestrator.processNextLifecycle()).toBe(true);

      expect(lifecycle.processed.map((j) => j.id)).toEqual(['job-l']);
      expect(runner.calls).toEqual([]);
      expect(publisher.published).toEqual([]);
      expect(claims.completed).toEqual([]);
      expect(claims.failed).toEqual([]);
    },
  );

  it('never hands a run or resume job to the lifecycle service', async () => {
    claims.enqueue('tenant_a', { id: 'job-r' });

    expect(await orchestrator.processNextLifecycle()).toBe(false);

    expect(lifecycle.processed).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it('refuses to build a worker input for a lifecycle job claimed in the runs lane', async () => {
    jest.spyOn(claims, 'claimNext').mockResolvedValueOnce({
      id: 'job-x',
      type: 'publish',
      schemaName: 'tenant_a',
      graphId: 'graph-1',
      userId: 'user-1',
      runId: null,
      attempts: 0,
      input: lifecycleInput,
    });

    await expect(orchestrator.processNext()).rejects.toThrow(
      "job 'job-x' of type 'publish' is not a run",
    );

    expect(runner.calls).toEqual([]);
    expect(claims.completed).toEqual([]);
    expect(claims.failed).toEqual([]);
  });

  it('returns false from the lifecycle lane when there is no registered tenant', async () => {
    registry.schemas = [];
    expect(await orchestrator.processNextLifecycle()).toBe(false);
  });

  it('round-robins the lifecycle lane across tenants, independently of the runs lane', async () => {
    registry.schemas = ['tenant_a', 'tenant_b'];
    for (const [schema, id] of [
      ['tenant_a', 'a-1'],
      ['tenant_a', 'a-2'],
      ['tenant_b', 'b-1'],
    ]) {
      claims.enqueue(schema, { id, type: 'retire' });
    }
    claims.enqueue('tenant_a', { id: 'run-a' });

    await orchestrator.processNextLifecycle();
    // Moves only the runs cursor.
    await orchestrator.processNext();
    await orchestrator.processNextLifecycle();

    expect(lifecycle.processed.map((j) => j.id)).toEqual(['a-1', 'b-1']);
  });

  it('leaves the job to its lease and rejects when the lifecycle service throws', async () => {
    claims.enqueue('tenant_a', { id: 'job-t', type: 'publish' });
    lifecycle.behaviour = () => Promise.reject(new Error('db gone'));

    await expect(orchestrator.processNextLifecycle()).rejects.toThrow(
      'db gone',
    );

    expect(claims.completed).toEqual([]);
    expect(claims.failed).toEqual([]);
  });

  describe.each([
    ['runs', 'run', () => orchestrator.processNext()],
    ['lifecycle', 'retire', () => orchestrator.processNextLifecycle()],
  ] as const)(
    'a tenant whose claim fails in the %s lane',
    (lane, type, processOne) => {
      let errors: jest.SpyInstance;
      let asked: string[];

      beforeEach(() => {
        registry.schemas = ['tenant_a', 'tenant_b', 'tenant_c'];
        errors = jest.spyOn(Logger.prototype, 'error').mockImplementation();
        asked = [];
        // Same queues, answering for the healthy tenants.
        const healthy = new FakeJobClaimService();
        healthy.pending = claims.pending;
        jest.spyOn(claims, 'claimNext').mockImplementation((schema, from) => {
          asked.push(schema);
          if (schema !== 'tenant_b') return healthy.claimNext(schema, from);
          return Promise.reject(
            new Error('Failed query: UPDATE flow_jobs', {
              cause: Object.assign(new Error('column does not exist'), {
                code: '42703',
              }),
            }),
          );
        });
      });

      afterEach(() => {
        jest.restoreAllMocks();
      });

      it('is logged and skipped, and the tenants after it are still served', async () => {
        claims.enqueue('tenant_c', { id: 'c-1', type });

        expect(await processOne()).toBe(true);

        expect(asked).toEqual(['tenant_a', 'tenant_b', 'tenant_c']);
        expect(errors).toHaveBeenCalledTimes(1);
        expect(errors).toHaveBeenCalledWith(
          `claim failed: lane=${lane} schema=tenant_b: Failed query: UPDATE flow_jobs | cause: column does not exist (code=42703)`,
          expect.any(String),
        );
      });

      it('is left behind by the cursor when no other tenant has work', async () => {
        expect(await processOne()).toBe(false);
        asked.length = 0;

        await processOne();

        expect(asked).toEqual(['tenant_c', 'tenant_a', 'tenant_b']);
      });
    },
  );
});
