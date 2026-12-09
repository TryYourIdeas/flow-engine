import { parentPort, workerData } from 'node:worker_threads';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { GraphInterpreter } from '../graph/graph-interpreter';
import { FakeLlmProvider } from '../graph/fake-llm-provider';
import { randomUUID } from 'node:crypto';
import type { AgentStepPort } from '../graph/agent-step.port';
import type {
  AgentStepAnswer,
  AgentStepRequest,
  WorkerData,
  WorkerMessage,
} from './worker-messages.types';

function post(message: WorkerMessage) {
  parentPort!.postMessage(message);
}

/**
 * The Agent node step needs the main thread (database, secrets, Docker): ask
 * it by message and wait for the answer with the same request id.
 */
function createAgentStepPort(): { port: AgentStepPort; close(): void } {
  const pending = new Map<
    string,
    { nodeId: string; resolve: (r: never) => void; reject: (e: Error) => void }
  >();
  const onMessage = (answer: AgentStepAnswer) => {
    if (answer.kind !== 'agent_step_result') return;
    const waiting = pending.get(answer.requestId);
    if (!waiting) return;
    pending.delete(answer.requestId);
    if (answer.ok) {
      waiting.resolve(answer.result as never);
    } else {
      waiting.reject(
        new Error(
          `Agent node "${waiting.nodeId}" failed: ${answer.message} (${answer.code})`,
        ),
      );
    }
  };
  parentPort!.on('message', onMessage);
  return {
    port: {
      run: (nodeId, state) =>
        new Promise((resolve, reject) => {
          const requestId = randomUUID();
          pending.set(requestId, { nodeId, resolve, reject });
          const request: AgentStepRequest = {
            kind: 'agent_step',
            requestId,
            nodeId,
            state,
          };
          parentPort!.postMessage(request);
        }),
    },
    close: () => {
      parentPort!.off('message', onMessage);
    },
  };
}

async function main() {
  const data = workerData as WorkerData;
  const connectionString =
    process.env.DATABASE_URL ??
    'postgres://flow_engine:flow_engine@localhost:5433/flow_engine';
  // Checkpoint tables live inside the run's own tenant schema (see
  // docs/architecture/ADR/0005-shared-multi-tenant-database.md) - the
  // schema option is what LangGraph's PostgresSaver uses to scope its own
  // checkpoints/checkpoint_writes tables there instead of "public".
  const checkpointer = PostgresSaver.fromConnString(connectionString, {
    schema: data.schemaName,
  });
  await checkpointer.setup();

  // NOTE: FakeLlmProvider is a placeholder wired here so this task is
  // end-to-end testable without a real provider dependency. Swapping in a
  // real LlmProviderPort implementation (keyed by node.data.provider) is a
  // follow-up task, not part of this plan.
  const agentSteps = createAgentStepPort();
  const interpreter = new GraphInterpreter(
    new FakeLlmProvider(),
    checkpointer,
    agentSteps.port,
  );

  try {
    let waiting: Extract<WorkerMessage, { kind: 'waiting_for_input' }> | null =
      null;

    const input =
      data.kind === 'start'
        ? ({ kind: 'start', input: data.input.input } as const)
        : ({ kind: 'resume', resumeValues: data.resumeValues } as const);

    for await (const event of interpreter.run(
      data.definition,
      data.runId,
      input,
    )) {
      if (event.kind === 'token') {
        post({ kind: 'token', nodeId: event.nodeId, token: event.token });
      } else {
        waiting = {
          kind: 'waiting_for_input',
          nodeId: event.nodeId,
          prompt: event.prompt,
          fields: event.fields,
          assigneeMode: event.assigneeMode,
          assigneeUserId: event.assigneeUserId,
        };
      }
    }

    post(waiting ?? { kind: 'done' });
  } catch (err) {
    post({
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    agentSteps.close();
  }
}

void main();
