import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { A2aError, sendMessage, waitReady } from './a2a-client';

interface SentMessage {
  method: string;
  params: {
    message: {
      role: string;
      messageId: string;
      parts: unknown[];
      metadata: Record<string, unknown>;
    };
  };
}

let server: Server;
let base: string;
let handler: (req: IncomingMessage, res: ServerResponse, body: string) => void;
const seen: Array<{
  headers: IncomingMessage['headers'];
  body: SentMessage;
}> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST') {
        seen.push({
          headers: req.headers,
          body: JSON.parse(body || '{}') as SentMessage,
        });
      }
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  seen.length = 0;
});

const rpcResult = (task: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: 1,
  result: { task },
});
const reply = (res: ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof value === 'string' ? value : JSON.stringify(value));
};
const completed = (
  result = 'the answer',
  messages: unknown[] = [
    { role: 'agent', content: [{ type: 'text', text: 'the answer' }] },
  ],
) =>
  rpcResult({
    id: 't1',
    status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [
      { artifactId: 'result', parts: [{ text: result }] },
      { artifactId: 'transcript', parts: [{ data: { messages } }] },
    ],
  });
const call = (over: Partial<Parameters<typeof sendMessage>[0]> = {}) =>
  sendMessage({
    baseUrl: base,
    secret: 'RUN-SECRET',
    text: 'Do it.',
    history: [],
    runId: 'run-1',
    nodeId: 'n1',
    signal: new AbortController().signal,
    maxReplyBytes: 1000,
    ...over,
  });

describe('sendMessage', () => {
  it('sends SendMessage with the secret, version and metadata', async () => {
    handler = (_q, res) => reply(res, completed());
    await call({
      author: 'form',
      history: [
        {
          role: 'user',
          name: 'run input',
          content: [{ type: 'text', text: 'hi' }],
        },
      ],
    });
    const { headers, body } = seen[0];
    expect(headers.authorization).toBe('Bearer RUN-SECRET');
    expect(headers['a2a-version']).toBe('1.0');
    expect(body.method).toBe('SendMessage');
    const message = body.params.message;
    expect(message.role).toBe('ROLE_USER');
    expect(typeof message.messageId).toBe('string');
    expect(message.parts).toEqual([{ text: 'Do it.' }]);
    expect(message.metadata['tryyourideas.com/run']).toEqual({
      runId: 'run-1',
      nodeId: 'n1',
    });
    expect(message.metadata['tryyourideas.com/author']).toBe('form');
    expect(message.metadata['tryyourideas.com/history']).toHaveLength(1);
  });

  it('leaves out the author and an empty history', async () => {
    handler = (_q, res) => reply(res, completed());
    await call();
    const metadata = seen[0].body.params.message.metadata;
    expect(metadata).not.toHaveProperty('tryyourideas.com/author');
    expect(metadata).not.toHaveProperty('tryyourideas.com/history');
  });

  it('returns the result text and the transcript messages when completed', async () => {
    handler = (_q, res) => reply(res, completed('42'));
    expect(await call()).toEqual({
      state: 'completed',
      result: '42',
      messages: [
        { role: 'agent', content: [{ type: 'text', text: 'the answer' }] },
      ],
    });
  });

  it('treats a missing transcript as no messages', async () => {
    handler = (_q, res) =>
      reply(
        res,
        rpcResult({
          status: { state: 'TASK_STATE_COMPLETED' },
          artifacts: [{ artifactId: 'result', parts: [{ text: 'x' }] }],
        }),
      );
    expect(await call()).toMatchObject({ state: 'completed', messages: [] });
  });

  it('fails when completed without a result', async () => {
    handler = (_q, res) =>
      reply(
        res,
        rpcResult({ status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [] }),
      );
    await expect(call()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('never returns a cut reply', async () => {
    handler = (_q, res) => reply(res, completed('x'.repeat(1001)));
    await expect(call()).rejects.toMatchObject({ code: 'REPLY_TOO_LARGE' });
  });

  it('maps input required, canceled and failed', async () => {
    handler = (_q, res) =>
      reply(
        res,
        rpcResult({
          status: {
            state: 'TASK_STATE_INPUT_REQUIRED',
            message: { parts: [{ text: 'QUESTION-TEXT' }] },
          },
        }),
      );
    expect(await call()).toEqual({ state: 'input_required' });
    handler = (_q, res) =>
      reply(res, rpcResult({ status: { state: 'TASK_STATE_CANCELED' } }));
    expect(await call()).toEqual({ state: 'canceled', code: null });
    handler = (_q, res) =>
      reply(
        res,
        rpcResult({
          status: {
            state: 'TASK_STATE_FAILED',
            message: {
              parts: [{ text: 'The agent step failed.' }],
              metadata: {
                'tryyourideas.com/error': {
                  code: 'MODEL_UNAVAILABLE',
                  retryable: true,
                },
              },
            },
          },
        }),
      );
    expect(await call()).toEqual({
      state: 'failed',
      code: 'MODEL_UNAVAILABLE',
    });
    handler = (_q, res) =>
      reply(
        res,
        rpcResult({
          status: {
            state: 'TASK_STATE_FAILED',
            message: {
              metadata: {
                'tryyourideas.com/error': { code: 'the prompt says: SECRET' },
              },
            },
          },
        }),
      );
    expect(await call()).toEqual({ state: 'failed', code: null });
  });

  it('keeps the reason of a rejection out of the result', async () => {
    handler = (_q, res) =>
      reply(
        res,
        rpcResult({
          status: {
            state: 'TASK_STATE_REJECTED',
            message: { parts: [{ text: 'REASON-TEXT quoting the prompt' }] },
          },
        }),
      );
    const outcome = await call();
    expect(outcome).toEqual({ state: 'rejected' });
    expect(JSON.stringify(outcome)).not.toContain('REASON-TEXT');
  });

  const bad: Array<[string, (res: ServerResponse) => void]> = [
    [
      'a JSON-RPC error',
      (res) =>
        reply(res, {
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32009, message: 'BODY-TEXT' },
        }),
    ],
    ['a body that is not JSON', (res) => reply(res, 'BODY-TEXT')],
    ['HTTP 401', (res) => reply(res, 'BODY-TEXT', 401)],
    [
      'an unknown task state',
      (res) => reply(res, rpcResult({ status: { state: 'TASK_STATE_WEIRD' } })),
    ],
  ];
  it.each(bad)(
    'throws A2aError without the body text on %s',
    async (_n, respond) => {
      handler = (_q, res) => respond(res);
      const error = await call().catch((e) => e as unknown);
      expect(error).toBeInstanceOf(A2aError);
      expect((error as Error).message).not.toContain('BODY-TEXT');
    },
  );

  it('refuses a response over the size limit', async () => {
    handler = (_q, res) => reply(res, completed('y'.repeat(500)));
    await expect(
      call({ maxResponseBytes: 200, maxReplyBytes: 10_000 }),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });

  it('stops when aborted', async () => {
    handler = () => undefined; // never answers
    const controller = new AbortController();
    const pending = call({ signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toBeInstanceOf(A2aError);
  });
});

describe('waitReady', () => {
  const opts = () => ({
    timeoutMs: 1500,
    signal: new AbortController().signal,
  });

  it('polls /readyz until it answers 200', async () => {
    let calls = 0;
    handler = (_q, res) => {
      calls += 1;
      reply(
        res,
        calls < 3 ? { code: 'STARTING' } : { status: 'ready' },
        calls < 3 ? 503 : 200,
      );
    };
    await waitReady(base, opts());
    expect(calls).toBe(3);
  });

  it('fails at once on MODEL_AUTH_FAILED', async () => {
    let calls = 0;
    handler = (_q, res) => {
      calls += 1;
      reply(res, { code: 'MODEL_AUTH_FAILED' }, 503);
    };
    await expect(waitReady(base, opts())).rejects.toMatchObject({
      code: 'MODEL_AUTH_FAILED',
    });
    expect(calls).toBe(1);
  });

  it('does not follow a redirect: it is not readiness and not a request to follow', async () => {
    let followed = 0;
    handler = (q, res) => {
      if (q.url === '/elsewhere') {
        followed += 1;
        return reply(res, { status: 'ready' }, 200);
      }
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    };
    await expect(
      waitReady(base, { ...opts(), timeoutMs: 300 }),
    ).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(followed).toBe(0);
  });

  it('gives up with NOT_READY after the timeout', async () => {
    handler = (_q, res) => reply(res, { code: 'STARTING' }, 503);
    await expect(
      waitReady(base, { ...opts(), timeoutMs: 300 }),
    ).rejects.toMatchObject({ code: 'NOT_READY' });
  });

  it('stops when aborted', async () => {
    handler = (_q, res) => reply(res, { code: 'STARTING' }, 503);
    const controller = new AbortController();
    const pending = waitReady(base, {
      timeoutMs: 5000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toBeInstanceOf(A2aError);
  });
});
