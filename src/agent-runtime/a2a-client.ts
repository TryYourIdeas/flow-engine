import { randomUUID } from 'node:crypto';
import type { Block, ConversationEntry } from '../graph/agent-step.port';
import type { AgentView } from './conversation';

/** A failure with a code and a reason safe to log and store: never body text, the prompt or the secret. */
export class A2aError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'A2aError';
  }
}

export type A2aOutcome =
  | {
      state: 'completed';
      result: string;
      messages: Array<Omit<ConversationEntry, 'node'>>;
    }
  | { state: 'input_required' }
  | { state: 'rejected' }
  | { state: 'failed' | 'canceled'; code: string | null };

const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const READY_POLL_MS = 100;
const READY_REQUEST_TIMEOUT_MS = 2000;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/** Polls `/readyz` of the container until it is ready. */
export async function waitReady(
  baseUrl: string,
  o: { timeoutMs: number; signal: AbortSignal },
): Promise<void> {
  const deadline = Date.now() + o.timeoutMs;
  while (!o.signal.aborted) {
    try {
      const response = await fetch(`${baseUrl}/readyz`, {
        // The container is untrusted: a redirect is neither readiness nor a
        // request the engine makes for it.
        redirect: 'error',
        signal: AbortSignal.any([
          o.signal,
          AbortSignal.timeout(READY_REQUEST_TIMEOUT_MS),
        ]),
      });
      if (response.status === 200) return;
      const body = (await readLimited(response, 4096)
        .then((text) => JSON.parse(text) as unknown)
        .catch(() => null)) as { code?: unknown } | null;
      if (body?.code === 'MODEL_AUTH_FAILED') {
        throw new A2aError(
          'the model endpoint refused the key',
          'MODEL_AUTH_FAILED',
        );
      }
    } catch (error) {
      if (error instanceof A2aError) throw error;
      // Not listening yet, or a slow answer: try again until the deadline.
    }
    if (Date.now() >= deadline) {
      throw new A2aError('the agent did not become ready in time', 'NOT_READY');
    }
    await sleep(READY_POLL_MS, o.signal);
  }
  throw new A2aError('the step was stopped', 'ABORTED');
}

async function readLimited(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new A2aError(
        'the agent response is too large',
        'RESPONSE_TOO_LARGE',
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface Part {
  text?: string;
  data?: { messages?: unknown };
}
interface Task {
  status?: {
    state?: string;
    message?: { metadata?: Record<string, unknown> };
  };
  artifacts?: Array<{ artifactId?: string; parts?: Part[] }>;
}

const artifact = (task: Task, id: string) =>
  task.artifacts?.find((a) => a.artifactId === id);

/** Sends the first and only message of a container's task and waits for its end. */
export async function sendMessage(o: {
  baseUrl: string;
  secret: string;
  text: string;
  author?: string;
  history: AgentView['history'];
  runId: string;
  nodeId: string;
  signal: AbortSignal;
  maxResponseBytes?: number;
  maxReplyBytes: number;
}): Promise<A2aOutcome> {
  const metadata: Record<string, unknown> = {
    'tryyourideas.com/run': { runId: o.runId, nodeId: o.nodeId },
  };
  if (o.author) metadata['tryyourideas.com/author'] = o.author;
  if (o.history.length > 0) metadata['tryyourideas.com/history'] = o.history;

  let raw: string;
  try {
    const response = await fetch(`${o.baseUrl}/a2a`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${o.secret}`,
        'A2A-Version': '1.0',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: {
            role: 'ROLE_USER',
            messageId: randomUUID(),
            parts: [{ text: o.text }],
            metadata,
          },
        },
      }),
      redirect: 'error',
      signal: o.signal,
    });
    if (!response.ok) {
      throw new A2aError(
        `the agent refused the call (HTTP ${response.status})`,
        `HTTP_${response.status}`,
      );
    }
    raw = await readLimited(
      response,
      o.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    );
  } catch (error) {
    if (error instanceof A2aError) throw error;
    throw new A2aError(
      o.signal.aborted
        ? 'the step was stopped'
        : 'the agent could not be reached',
      o.signal.aborted ? 'ABORTED' : 'UNREACHABLE',
    );
  }

  let body: { result?: { task?: Task }; error?: unknown } | null;
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    body = null;
  }
  if (!body || body.error !== undefined) {
    throw new A2aError('the agent answered with an error', 'BAD_RESPONSE');
  }
  const task = body.result?.task;
  const state = task?.status?.state;
  switch (state) {
    case 'TASK_STATE_COMPLETED': {
      const parts = artifact(task!, 'result')?.parts;
      if (!parts) {
        throw new A2aError(
          'the agent answered without a result',
          'BAD_RESPONSE',
        );
      }
      const result = parts.map((p) => p.text ?? '').join('');
      if (Buffer.byteLength(result) > o.maxReplyBytes) {
        throw new A2aError('the reply is too large', 'REPLY_TOO_LARGE');
      }
      const transcript = artifact(task!, 'transcript')?.parts?.[0]?.data
        ?.messages;
      return {
        state: 'completed',
        result,
        messages: Array.isArray(transcript)
          ? (transcript as Array<{
              role: 'user' | 'agent';
              name?: string;
              content: Block[];
            }>)
          : [],
      };
    }
    case 'TASK_STATE_INPUT_REQUIRED':
      return { state: 'input_required' };
    case 'TASK_STATE_REJECTED':
      // The reason is model text that can quote the prompt: not read.
      return { state: 'rejected' };
    case 'TASK_STATE_CANCELED':
      return { state: 'canceled', code: null };
    case 'TASK_STATE_FAILED': {
      const error = task?.status?.message?.metadata?.[
        'tryyourideas.com/error'
      ] as { code?: unknown } | undefined;
      return {
        state: 'failed',
        // The code is container text: only a code-shaped one goes on.
        code:
          typeof error?.code === 'string' &&
          /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
            ? error.code
            : null,
      };
    }
    default:
      throw new A2aError(
        'the agent answered with an unknown state',
        'BAD_RESPONSE',
      );
  }
}
