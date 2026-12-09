import { Injectable } from '@nestjs/common';
import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import type {
  AgentStepAnswer,
  AgentStepRequest,
  WorkerData,
  WorkerMessage,
} from './worker-messages.types';
import type { AgentStepService } from '../agent-runtime/agent-step.service';
import { AgentStepError } from '../agent-runtime/agent-step.service';

@Injectable()
export class WorkerRunnerService {
  /** Absent when the engine is built without Agent node support: such a step answers "not enabled". */
  private readonly active = new Set<{
    abort: AbortController;
    inFlight: Set<Promise<void>>;
  }>();

  private closing = false;

  constructor(private readonly agentSteps?: AgentStepService) {}

  /** Stops every running agent step and waits until their containers are gone. */
  async shutdown(): Promise<void> {
    // A run still reading its flow version has no entry yet: it must not start.
    this.closing = true;
    const runs = [...this.active];
    for (const run of runs) run.abort.abort();
    await Promise.allSettled(runs.flatMap((run) => [...run.inFlight]));
  }

  async *run(data: WorkerData): AsyncGenerator<WorkerMessage> {
    if (this.closing) {
      yield { kind: 'error', message: 'the engine is shutting down' };
      return;
    }
    const isTs = __filename.endsWith('.ts');
    const workerPath = path.join(
      __dirname,
      isTs ? 'graph-execution.worker.ts' : 'graph-execution.worker.js',
    );

    const worker = new Worker(workerPath, {
      workerData: data,
      execArgv: isTs ? ['-r', 'ts-node/register'] : [],
    });

    const abort = new AbortController();
    const inFlight = new Set<Promise<void>>();
    const entry = { abort, inFlight };
    this.active.add(entry);
    const answerStep = (request: AgentStepRequest): Promise<void> => {
      const reply = (answer: AgentStepAnswer) => {
        try {
          worker.postMessage(answer);
        } catch {
          // The worker is gone: nobody waits for the answer.
        }
      };
      const fail = (message: string, code: string) =>
        reply({
          kind: 'agent_step_result',
          requestId: request.requestId,
          ok: false,
          message,
          code,
        });
      if (!this.agentSteps) {
        fail('agent nodes are not enabled', 'DISABLED');
        return Promise.resolve();
      }
      if (!data.graphId || !data.jobId || data.graphVersion == null) {
        fail(
          'agent nodes need a flow version, and this job has none',
          'NO_FLOW_VERSION',
        );
        return Promise.resolve();
      }
      return this.agentSteps
        .run(
          {
            schemaName: data.schemaName,
            jobId: data.jobId,
            runId: data.runId,
            graphId: data.graphId,
            graphVersion: data.graphVersion,
          },
          request.nodeId,
          request.state,
          abort.signal,
        )
        .then(
          (result) =>
            reply({
              kind: 'agent_step_result',
              requestId: request.requestId,
              ok: true,
              result,
            }),
          (error: unknown) =>
            // Only a step's own error has a message that is safe to pass on.
            error instanceof AgentStepError
              ? fail(error.message, error.code)
              : fail('the agent step failed unexpectedly', 'INTERNAL'),
        );
    };

    const messages: WorkerMessage[] = [];
    let resolveNext: (() => void) | null = null;
    let finished = false;

    worker.on('message', (message: WorkerMessage | AgentStepRequest) => {
      if (message.kind === 'agent_step') {
        const step = answerStep(message);
        inFlight.add(step);
        void step.finally(() => inFlight.delete(step));
        return;
      }
      messages.push(message);
      if (
        message.kind === 'done' ||
        message.kind === 'error' ||
        message.kind === 'waiting_for_input'
      ) {
        finished = true;
      }
      resolveNext?.();
    });

    worker.on('error', (err: Error) => {
      messages.push({ kind: 'error', message: err.message });
      finished = true;
      resolveNext?.();
    });

    worker.on('exit', (code: number) => {
      if (!finished) {
        messages.push({
          kind: 'error',
          message: `worker exited unexpectedly (code ${code})`,
        });
        finished = true;
        resolveNext?.();
      }
    });

    try {
      while (true) {
        while (messages.length > 0) {
          const message = messages.shift()!;
          yield message;
          if (
            message.kind === 'done' ||
            message.kind === 'error' ||
            message.kind === 'waiting_for_input'
          ) {
            return;
          }
        }
        if (finished) return;
        await new Promise<void>((resolve) => {
          resolveNext = resolve;
        });
      }
    } finally {
      // The run is over, however it ended: steps still running stop and
      // remove their containers before the run is reported as finished.
      abort.abort();
      await Promise.allSettled([...inFlight]);
      this.active.delete(entry);
      await worker.terminate();
    }
  }
}
