import { Logger } from '@nestjs/common';
import { IamCallError, IamRegistrarClient } from './registrar-client';

const TOKEN = 'reg_test-token-not-a-real-secret';
const PUBLIC_KEY = {
  kty: 'OKP' as const,
  crv: 'Ed25519' as const,
  x: 'abc123',
};
const BASE = 'https://iam.example.com/api/clients/flow%20client/agents';

const AGENT = {
  agentId: 'writer-v2-0-0',
  subject: 'agent:acme:writer-v2-0-0',
  name: 'writer',
  version: '2.0.0',
  status: 'active',
  kid: 'kid-1',
  applications: ['app-1'],
  keys: [],
  lastLoginAt: null,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The body Nitro sends for iam's `createError({ data: { message } })`. */
function iamNotFound(message: string): Response {
  return json(404, {
    error: true,
    statusCode: 404,
    statusMessage: 'Server Error',
    data: { message },
  });
}

// 404s that did not come from iam's own agent routes.
const FOREIGN_404S: [string, () => Response][] = [
  ['an empty body', () => empty(404)],
  [
    'an HTML page',
    () => new Response('<html>Not Found</html>', { status: 404 }),
  ],
  [
    "an unmatched route's JSON",
    () => json(404, { statusCode: 404, message: 'Page not found: /api/x' }),
  ],
  ['another message', () => iamNotFound('Client not found.')],
  [
    'the message outside data',
    () => json(404, { message: 'Agent not found.' }),
  ],
  ['JSON null', () => json(404, null)],
];

function empty(status: number): Response {
  return new Response(null, { status });
}

describe('IamRegistrarClient', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;
  let logged: string[];
  let client: IamRegistrarClient;

  beforeEach(() => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected fetch'));
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        });
    }
    client = new IamRegistrarClient({
      iamUrl: 'https://iam.example.com/',
      iamClientId: 'flow client',
      iamHttpTimeoutMs: 50,
    });
  });

  afterEach(() => {
    delete process.env.NUXT_ADD_DEBUG_LOGS;
    jest.restoreAllMocks();
  });

  function request(call = 0) {
    const [url, init] = fetchMock.mock.calls[call];
    const headers = init?.headers as Record<string, string>;
    return {
      url: url as string,
      method: init?.method,
      headers,
      body:
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as unknown)
          : init?.body,
      init: init as RequestInit,
    };
  }

  async function failure(promise: Promise<unknown>): Promise<IamCallError> {
    const err: unknown = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(IamCallError);
    return err as IamCallError;
  }

  function register() {
    return client.registerAgent(TOKEN, {
      name: 'writer',
      version: '2.0.0',
      publicKey: PUBLIC_KEY,
      applications: ['app-1'],
    });
  }

  describe('registerAgent', () => {
    it('posts the agent with the bearer token and maps a 201 as created', async () => {
      fetchMock.mockResolvedValueOnce(json(201, AGENT));

      await expect(register()).resolves.toEqual({
        agentId: 'writer-v2-0-0',
        subject: 'agent:acme:writer-v2-0-0',
        kid: 'kid-1',
        created: true,
      });

      const sent = request();
      expect(sent.url).toBe(BASE);
      expect(sent.method).toBe('POST');
      expect(sent.headers).toEqual({
        authorization: `Bearer ${TOKEN}`,
        accept: 'application/json',
        'content-type': 'application/json',
      });
      expect(sent.body).toEqual({
        name: 'writer',
        version: '2.0.0',
        publicKey: PUBLIC_KEY,
        applications: ['app-1'],
      });
      expect(sent.init.signal).toBeInstanceOf(AbortSignal);
      expect(sent.init.redirect).toBe('manual');
    });

    it('maps a 200 repeat registration as not created', async () => {
      fetchMock.mockResolvedValueOnce(json(200, AGENT));
      await expect(register()).resolves.toMatchObject({ created: false });
    });

    it('sends only the public members of the key', async () => {
      fetchMock.mockResolvedValueOnce(json(201, AGENT));
      await client.registerAgent(TOKEN, {
        name: 'writer',
        version: '2.0.0',
        publicKey: { ...PUBLIC_KEY, d: 'private' } as typeof PUBLIC_KEY,
        applications: [],
      });
      expect(request().body).toMatchObject({ publicKey: PUBLIC_KEY });
      expect(JSON.stringify(request().body)).not.toContain('private');
    });

    it('surfaces a 409 with the reason iam gave, as not transient', async () => {
      fetchMock.mockResolvedValueOnce(
        json(409, {
          statusCode: 409,
          data: { message: 'Agent is already registered.' },
        }),
      );
      const err = await failure(register());
      expect(err.status).toBe(409);
      expect(err.transient).toBe(false);
      expect(err.message).toContain('Agent is already registered.');
    });

    it('rejects a success answer without a kid', async () => {
      fetchMock.mockResolvedValueOnce(json(201, { ...AGENT, kid: null }));
      const err = await failure(register());
      expect(err.status).toBe(201);
      expect(err.transient).toBe(false);
    });
  });

  describe('failures', () => {
    it.each([
      [500, true],
      [502, true],
      [503, true],
      [429, true],
      [400, false],
      [401, false],
      [403, false],
      [404, false],
      [302, false],
    ])('status %i has transient=%s', async (status, transient) => {
      fetchMock.mockResolvedValueOnce(empty(status));
      const err = await failure(register());
      expect(err.status).toBe(status);
      expect(err.transient).toBe(transient);
    });

    it('treats a network error as transient and keeps its code', async () => {
      fetchMock.mockRejectedValueOnce(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
        }),
      );
      const err = await failure(register());
      expect(err.status).toBeNull();
      expect(err.transient).toBe(true);
      expect(err.message).toContain('ECONNREFUSED');
    });

    it('aborts a hanging call after the timeout as transient', async () => {
      // The pending timer keeps the event loop alive: AbortSignal.timeout's is unref'ed.
      let keepAlive: NodeJS.Timeout | undefined;
      fetchMock.mockImplementationOnce(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            keepAlive = setTimeout(
              () => reject(new Error('not aborted')),
              2000,
            );
            init?.signal?.addEventListener('abort', () =>
              reject(init.signal?.reason as Error),
            );
          }),
      );
      const err = await failure(register());
      clearTimeout(keepAlive);
      expect(err.status).toBeNull();
      expect(err.transient).toBe(true);
      expect(err.message).toContain('timed out after 50 ms');
    });

    it('treats a body that cannot be read as transient', async () => {
      const response = json(200, AGENT);
      jest
        .spyOn(response, 'text')
        .mockRejectedValueOnce(new TypeError('terminated'));
      fetchMock.mockResolvedValueOnce(response);
      const err = await failure(register());
      expect(err.transient).toBe(true);
    });

    it('treats a success answer that is not JSON as not transient', async () => {
      fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200 }));
      const err = await failure(register());
      expect(err.status).toBe(200);
      expect(err.transient).toBe(false);
    });

    it('never puts the token in an error or log, even when echoed back', async () => {
      process.env.NUXT_ADD_DEBUG_LOGS = 'true';
      fetchMock.mockResolvedValueOnce(
        json(400, { data: { message: `bad token ${TOKEN}` } }),
      );
      const echoed = await failure(register());
      fetchMock.mockRejectedValueOnce(
        new TypeError(`invalid header Bearer ${TOKEN}`),
      );
      const thrown = await failure(register());

      for (const err of [echoed, thrown]) {
        expect(
          `${err.message} ${err.stack} ${String(err.cause)}`,
        ).not.toContain(TOKEN);
      }
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.join('\n')).not.toContain(TOKEN);
    });

    it('refuses a token that is not a legal header value without calling iam', async () => {
      const bad = 'reg_secret\nsecond-line';
      const err = await failure(client.getAgent(bad, 'writer-v2-0-0'));
      expect(err.transient).toBe(false);
      expect(err.status).toBeNull();
      expect(err.message).not.toContain('reg_secret');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('getAgent', () => {
    it('reads the agent without a body', async () => {
      fetchMock.mockResolvedValueOnce(json(200, AGENT));
      await expect(client.getAgent(TOKEN, 'writer-v2-0-0')).resolves.toEqual({
        agentId: 'writer-v2-0-0',
        subject: 'agent:acme:writer-v2-0-0',
        kid: 'kid-1',
        applications: ['app-1'],
      });
      const sent = request();
      expect(sent.url).toBe(`${BASE}/writer-v2-0-0`);
      expect(sent.method).toBe('GET');
      expect(sent.body).toBeUndefined();
      expect(sent.headers).toEqual({
        authorization: `Bearer ${TOKEN}`,
        accept: 'application/json',
      });
    });

    it('keeps a null kid (no live key)', async () => {
      fetchMock.mockResolvedValueOnce(json(200, { ...AGENT, kid: null }));
      await expect(
        client.getAgent(TOKEN, 'writer-v2-0-0'),
      ).resolves.toMatchObject({ kid: null });
    });

    it('returns null on 404', async () => {
      fetchMock.mockResolvedValueOnce(empty(404));
      await expect(client.getAgent(TOKEN, 'gone')).resolves.toBeNull();
    });

    it('throws on other failures', async () => {
      fetchMock.mockResolvedValueOnce(empty(500));
      const err = await failure(client.getAgent(TOKEN, 'writer-v2-0-0'));
      expect(err.transient).toBe(true);
    });
  });

  describe('setApplications', () => {
    it('puts the application list', async () => {
      fetchMock.mockResolvedValueOnce(json(200, AGENT));
      await expect(
        client.setApplications(TOKEN, 'writer-v2-0-0', ['app-1', 'app-2']),
      ).resolves.toBeUndefined();
      const sent = request();
      expect(sent.url).toBe(`${BASE}/writer-v2-0-0/applications`);
      expect(sent.method).toBe('PUT');
      expect(sent.body).toEqual({ applications: ['app-1', 'app-2'] });
    });

    it('throws on 404', async () => {
      fetchMock.mockResolvedValueOnce(empty(404));
      const err = await failure(client.setApplications(TOKEN, 'gone', []));
      expect(err.status).toBe(404);
      expect(err.transient).toBe(false);
    });
  });

  describe('revokeKey', () => {
    it('posts the reason to the key', async () => {
      fetchMock.mockResolvedValueOnce(json(200, AGENT));
      await expect(
        client.revokeKey(TOKEN, AGENT.agentId, 'kid/1', 'flow version retired'),
      ).resolves.toBe('revoked');
      const sent = request();
      expect(sent.url).toBe(`${BASE}/writer-v2-0-0/keys/kid%2F1/revoke`);
      expect(sent.method).toBe('POST');
      expect(sent.body).toEqual({ reason: 'flow version retired' });
    });

    it.each(['Agent not found.', 'Key not found.'])(
      "counts iam's 404 '%s' as already done",
      async (message) => {
        fetchMock.mockResolvedValueOnce(iamNotFound(message));
        await expect(client.revokeKey(TOKEN, 'a', 'k', 'r')).resolves.toBe(
          'already',
        );
      },
    );

    it.each(FOREIGN_404S)('fails on a 404 with %s', async (_name, response) => {
      fetchMock.mockResolvedValueOnce(response());
      const err = await failure(client.revokeKey(TOKEN, 'a', 'k', 'r'));
      expect(err.status).toBe(404);
      expect(err.transient).toBe(false);
    });

    // A wrong IAM_URL or a proxy answering 2xx must not count as a revocation.
    it.each([
      ['an empty 200', () => empty(200)],
      ['an HTML page', () => new Response('<html>OK</html>', { status: 200 })],
      ['another JSON body', () => json(200, { ok: true })],
      ['a 204', () => empty(204)],
      ['another agent', () => json(200, { ...AGENT, agentId: 'other' })],
    ])('fails on %s', async (_name, response) => {
      fetchMock.mockResolvedValueOnce(response());
      const err = await failure(
        client.revokeKey(TOKEN, AGENT.agentId, 'k', 'r'),
      );
      expect(err.message).toContain('unexpected response');
      expect(err.transient).toBe(false);
    });

    it('throws on other failures', async () => {
      fetchMock.mockResolvedValueOnce(empty(503));
      const err = await failure(client.revokeKey(TOKEN, 'a', 'k', 'r'));
      expect(err.transient).toBe(true);
    });
  });

  describe('removeAgent', () => {
    it('deletes the agent (204)', async () => {
      fetchMock.mockResolvedValueOnce(empty(204));
      await expect(client.removeAgent(TOKEN, 'writer-v2-0-0')).resolves.toBe(
        'removed',
      );
      const sent = request();
      expect(sent.url).toBe(`${BASE}/writer-v2-0-0`);
      expect(sent.method).toBe('DELETE');
      expect(sent.body).toBeUndefined();
    });

    it.each([
      ['an empty 200', () => empty(200)],
      ['a 200 with a body', () => json(200, AGENT)],
      ['a 202', () => empty(202)],
    ])('fails on %s', async (_name, response) => {
      fetchMock.mockResolvedValueOnce(response());
      const err = await failure(client.removeAgent(TOKEN, 'writer-v2-0-0'));
      expect(err.message).toContain('unexpected response');
      expect(err.transient).toBe(false);
    });

    it("counts iam's 'Agent not found.' as absent", async () => {
      fetchMock.mockResolvedValueOnce(iamNotFound('Agent not found.'));
      await expect(client.removeAgent(TOKEN, 'gone')).resolves.toBe('absent');
    });

    it.each([
      ...FOREIGN_404S,
      ['a key message', () => iamNotFound('Key not found.')],
    ] as typeof FOREIGN_404S)(
      'fails on a 404 with %s',
      async (_name, response) => {
        fetchMock.mockResolvedValueOnce(response());
        const err = await failure(client.removeAgent(TOKEN, 'gone'));
        expect(err.status).toBe(404);
        expect(err.transient).toBe(false);
      },
    );

    it('keeps the token out of the error for a 404 that echoes it', async () => {
      fetchMock.mockResolvedValueOnce(iamNotFound(`no route for ${TOKEN}`));
      const err = await failure(client.removeAgent(TOKEN, 'gone'));
      expect(err.message).not.toContain(TOKEN);
      expect(logged.join('\n')).not.toContain(TOKEN);
    });

    it('throws on other failures', async () => {
      fetchMock.mockResolvedValueOnce(empty(401));
      const err = await failure(client.removeAgent(TOKEN, 'a'));
      expect(err.status).toBe(401);
      expect(err.transient).toBe(false);
    });
  });
});
