import { createPublicKey, verify } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deriveAgentKey, keyId } from '../crypto/agent-keys';
import { AgentSigner, SigningError, type SigningAgent } from './agent-signer';

const MASTER = Buffer.alloc(32, 7);
const IAM = {
  url: 'https://iam.example.com',
  issuer: 'https://iam.example.com',
  resource: 'https://acme.example.com',
  timeoutMs: 2000,
};
const base = {
  tenantSlug: 'acme',
  iamName: 'fabcde-helper',
  graphVersion: 3,
  keyVersion: 1,
};
const publicKey = new AgentSigner(MASTER).publicKeyFor(base);
const agent: SigningAgent = {
  ...base,
  subject: 'agent:acme:helper',
  kid: publicKey.kid,
};

interface Call {
  url: string;
  init: RequestInit;
}
function fakeFetch(
  respond: () => Response | Promise<Response>,
  calls: Call[] = [],
): typeof fetch {
  return (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(respond());
  };
}
const ok = () =>
  new Response(
    JSON.stringify({ access_token: 'TOKEN-VALUE', expires_in: 300 }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
const decode = (part: string) =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;

describe('AgentSigner', () => {
  it('gives the same public key and kid as the key derivation', () => {
    const { publicJwk } = deriveAgentKey({ master: MASTER, ...base });
    expect(publicKey.publicJwk).toEqual(publicJwk);
    expect(publicKey.kid).toBe(keyId(publicJwk));
  });

  it('requests a token with a signed assertion, form encoded', async () => {
    const calls: Call[] = [];
    const signer = new AgentSigner(MASTER, () => 1_000_000);
    const token = await signer.accessTokenFor(agent, IAM, fakeFetch(ok, calls));
    expect(token).toBe('TOKEN-VALUE');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://iam.example.com/token');
    expect(calls[0].init.method).toBe('POST');
    const form = new URLSearchParams(calls[0].init.body as string);
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('client_assertion_type')).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    expect(form.get('resource')).toBe('https://acme.example.com');

    const [h, c, sig] = form.get('client_assertion')!.split('.');
    expect(decode(h)).toEqual({
      alg: 'EdDSA',
      typ: 'client-authentication+jwt',
      kid: agent.kid,
    });
    const claims = decode(c);
    expect(claims).toMatchObject({
      iss: agent.subject,
      sub: agent.subject,
      aud: IAM.issuer,
      iat: 1_000_000,
      exp: 1_000_045,
    });
    expect(typeof claims.jti).toBe('string');
    const key = createPublicKey({ key: publicKey.publicJwk, format: 'jwk' });
    expect(
      verify(
        null,
        Buffer.from(`${h}.${c}`),
        key,
        Buffer.from(sig, 'base64url'),
      ),
    ).toBe(true);
  });

  it('uses a new jti for every call', async () => {
    const calls: Call[] = [];
    const signer = new AgentSigner(MASTER);
    await signer.accessTokenFor(agent, IAM, fakeFetch(ok, calls));
    await signer.accessTokenFor(agent, IAM, fakeFetch(ok, calls));
    const jti = calls.map(
      (call) =>
        decode(
          new URLSearchParams(call.init.body as string)
            .get('client_assertion')!
            .split('.')[1],
        ).jti,
    );
    expect(jti[0]).not.toBe(jti[1]);
  });

  const failures: Array<[string, () => Response | Promise<Response>]> = [
    ['401', () => new Response('SECRET-BODY', { status: 401 })],
    ['500', () => new Response('SECRET-BODY', { status: 500 })],
    ['not JSON', () => new Response('SECRET-BODY', { status: 200 })],
    [
      'no access_token',
      () => new Response('{"error":"SECRET-BODY"}', { status: 200 }),
    ],
    [
      'a network error',
      () => {
        throw new Error('connect ECONNREFUSED SECRET-BODY');
      },
    ],
  ];
  it.each(failures)(
    'throws SigningError, leaking nothing, on %s',
    async (_n, respond) => {
      let assertion = '';
      const signer = new AgentSigner(MASTER);
      const f = (_u: string, init: RequestInit) => {
        assertion = new URLSearchParams(init.body as string).get(
          'client_assertion',
        )!;
        return Promise.resolve().then(respond);
      };
      const error = await signer
        .accessTokenFor(agent, IAM, f)
        .catch((e) => e as unknown);
      expect(error).toBeInstanceOf(SigningError);
      const message = (error as Error).message;
      expect(message).not.toContain('SECRET-BODY');
      expect(message).not.toContain(assertion);
      expect(message).not.toContain('TOKEN-VALUE');
    },
  );

  it('carries the HTTP status of a refusal', async () => {
    const error = await new AgentSigner(MASTER)
      .accessTokenFor(
        agent,
        IAM,
        fakeFetch(() => new Response('x', { status: 401 })),
      )
      .catch((e) => e as SigningError);
    expect((error as SigningError).status).toBe(401);
  });

  it('times out', async () => {
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new Error('aborted')),
        );
      })) as unknown as typeof fetch;
    const error = await new AgentSigner(MASTER)
      .accessTokenFor(agent, { ...IAM, timeoutMs: 20 }, hang)
      .catch((e) => e as unknown);
    expect(error).toBeInstanceOf(SigningError);
  });

  it('is the only non-spec file that derives agent keys', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts') && !path.endsWith('.spec.ts'))
          files.push(path);
      }
    };
    walk(join(__dirname, '..'));
    const users = files
      .filter((f) => !f.includes(`${join('src', 'crypto')}`))
      .filter((f) => /deriveAgentKey\(/.test(readFileSync(f, 'utf8')))
      .map((f) => f.split('src/')[1]);
    expect(users).toEqual(['agent-runtime/agent-signer.ts']);
  });
});
