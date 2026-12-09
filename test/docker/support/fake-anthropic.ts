import { once } from 'node:events';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';

/** What the fake model says next: text, or a tool call. */
export type Script =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; input: object };

/**
 * A small stand-in for the Anthropic API, enough for one agent run: the model
 * probe and streamed messages. It listens on every address so a container can
 * reach it through its network gateway.
 */
export async function startFakeAnthropic(tls: { cert: string; key: string }) {
  const requests: Array<{ method: string; url: string }> = [];
  const scripts: Script[] = [];
  let probeStatus = 200;

  const server = createServer(tls, (req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '' });
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      if (req.method === 'GET' && (req.url ?? '').includes('/v1/models/')) {
        res.writeHead(probeStatus, { 'content-type': 'application/json' });
        res.end(
          probeStatus === 200
            ? JSON.stringify({
                type: 'model',
                id: 'm',
                display_name: 'm',
                created_at: '2026-01-01T00:00:00Z',
                max_tokens: null,
                max_input_tokens: null,
              })
            : JSON.stringify({
                type: 'error',
                error: { type: 'authentication_error', message: 'bad key' },
              }),
        );
        return;
      }
      const script = scripts.shift() ?? { kind: 'text', text: 'ok' };
      const model = (JSON.parse(body || '{}') as { model?: string }).model;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, data: object) =>
        res.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
        );
      send('message_start', {
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      });
      if (script.kind === 'text') {
        send('content_block_start', {
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        send('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: script.text },
        });
      } else {
        send('content_block_start', {
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'toolu_1',
            name: script.name,
            input: {},
          },
        });
        send('content_block_delta', {
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify(script.input),
          },
        });
      }
      send('content_block_stop', { index: 0 });
      send('message_delta', {
        delta: {
          stop_reason: script.kind === 'text' ? 'end_turn' : 'tool_use',
          stop_sequence: null,
          stop_details: null,
        },
        usage: { output_tokens: 7 },
      });
      send('message_stop', {});
      res.end();
    });
  });
  server.listen(0, '0.0.0.0');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    port,
    requests,
    script: (...next: Script[]) => void scripts.push(...next),
    probeStatus: (status: number) => void (probeStatus = status),
    reset: () => {
      requests.length = 0;
      scripts.length = 0;
      probeStatus = 200;
    },
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
export type FakeAnthropic = Awaited<ReturnType<typeof startFakeAnthropic>>;
