import type {
  GraphDefinition,
  FormField,
} from '../graph/graph-definition.types';
import type { AgentStepResult } from '../graph/agent-step.port';

/**
 * What the main thread needs to run Agent node steps. Present on every job the
 * orchestrator starts; a job without a flow version cannot run Agent nodes.
 */
export interface WorkerJobContext {
  jobId?: string;
  graphId?: string;
  graphVersion?: number | null;
}

export interface RunJobInput {
  definition: GraphDefinition;
  input: { input: string };
}

export interface ResumeJobInput {
  definition: GraphDefinition;
  resumeValues: Record<string, unknown>;
}

export type WorkerData =
  | ({
      kind: 'start';
      runId: string;
      schemaName: string;
    } & WorkerJobContext &
      RunJobInput)
  | ({
      kind: 'resume';
      runId: string;
      schemaName: string;
    } & WorkerJobContext &
      ResumeJobInput);

/** Worker to main thread: a request to run an Agent node step. Not progress. */
export interface AgentStepRequest {
  kind: 'agent_step';
  requestId: string;
  nodeId: string;
  state: Record<string, unknown>;
}

/** Main thread to worker: the answer to one AgentStepRequest. */
export type AgentStepAnswer =
  | {
      kind: 'agent_step_result';
      requestId: string;
      ok: true;
      result: AgentStepResult;
    }
  | {
      kind: 'agent_step_result';
      requestId: string;
      ok: false;
      message: string;
      code: string;
    };

export type WorkerMessage =
  | { kind: 'token'; nodeId: string; token: string }
  | {
      kind: 'waiting_for_input';
      nodeId: string;
      prompt: string;
      fields: FormField[];
      assigneeMode: 'launcher' | 'specific_user';
      assigneeUserId?: string;
    }
  | { kind: 'done' }
  | { kind: 'error'; message: string };
