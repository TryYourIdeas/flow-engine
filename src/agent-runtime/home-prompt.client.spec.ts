import { fetchAgentPrompt, PromptFetchError } from './home-prompt.client';

const args = {
  homeUrl: 'https://acme.example.com',
  token: 'TOKEN-VALUE',
  timeoutMs: 2000,
};

interface Call {
  url: string;
  init: RequestInit;
}
const fake =
  (respond: () => Response | Promise<Response>, calls: Call[] = []) =>
  (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve().then(respond);
  };

describe('fetchAgentPrompt', () => {
  it('calls the prompt route with the bearer token and returns the prompt', async () => {
    const calls: Call[] = [];
    const result = await fetchAgentPrompt(
      args,
      fake(() => Response.json({ content: 'You help.', version: 3 }), calls),
    );
    expect(result).toEqual({ content: 'You help.', version: 3 });
    expect(calls[0].url).toBe(
      'https://acme.example.com/api/agent-runtime/prompt',
    );
    expect(calls[0].init.method).toBe('GET');
    expect(
      (calls[0].init.headers as Record<string, string>).authorization,
    ).toBe('Bearer TOKEN-VALUE');
    expect(calls[0].init.redirect).toBe('error');
  });

  it('accepts a home URL with a trailing slash', async () => {
    const calls: Call[] = [];
    await fetchAgentPrompt(
      { ...args, homeUrl: 'https://acme.example.com/' },
      fake(() => Response.json({ content: 'x', version: 1 }), calls),
    );
    expect(calls[0].url).toBe(
      'https://acme.example.com/api/agent-runtime/prompt',
    );
  });

  const failures: Array<
    [string, () => Response | Promise<Response>, number | null]
  > = [
    ['401', () => new Response('PROMPT-TEXT', { status: 401 }), 401],
    ['404', () => new Response('PROMPT-TEXT', { status: 404 }), 404],
    ['500', () => new Response('PROMPT-TEXT', { status: 500 }), 500],
    ['bad JSON', () => new Response('PROMPT-TEXT', { status: 200 }), 200],
    ['a wrong shape', () => Response.json({ content: 'PROMPT-TEXT' }), 200],
    ['an empty prompt', () => Response.json({ content: '', version: 1 }), 200],
    [
      'a network error',
      () => {
        throw new Error('boom TOKEN-VALUE PROMPT-TEXT');
      },
      null,
    ],
  ];
  it.each(failures)(
    'throws PromptFetchError, leaking nothing, on %s',
    async (_n, respond, status) => {
      const error = await fetchAgentPrompt(args, fake(respond)).catch(
        (e) => e as unknown,
      );
      expect(error).toBeInstanceOf(PromptFetchError);
      expect((error as PromptFetchError).status).toBe(status);
      expect((error as Error).message).not.toContain('PROMPT-TEXT');
      expect((error as Error).message).not.toContain('TOKEN-VALUE');
    },
  );

  it('times out', async () => {
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new Error('aborted')),
        );
      })) as unknown as typeof fetch;
    const error = await fetchAgentPrompt(
      { ...args, timeoutMs: 20 },
      hang,
    ).catch((e) => e as unknown);
    expect(error).toBeInstanceOf(PromptFetchError);
  });
});
