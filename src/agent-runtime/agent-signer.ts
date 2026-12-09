import { randomUUID, sign } from 'node:crypto';
import type { EngineConfig } from '../config/config';
import { deriveAgentKey, keyId, type AgentKey } from '../crypto/agent-keys';

/** The first piece of the credential broker: the only code that derives agent keys. */

export interface SigningAgent {
  tenantSlug: string;
  iamName: string;
  graphVersion: number;
  keyVersion: number;
  /** The agent's subject in iam (`agent:<tenant>:<name>`), recorded at registration. */
  subject: string;
  kid: string;
}

export interface IamLogin {
  url: string;
  /** Audience of the assertion: iam's issuer identifier. */
  issuer: string;
  /** The application the token is for: the tenant's home address. */
  resource: string;
  timeoutMs: number;
}

/** A failure with a reason safe to log and store: never the assertion, the token or iam's answer. */
export class SigningError extends Error {
  constructor(
    message: string,
    /** HTTP status of iam's answer, or null when there was none. */
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'SigningError';
  }
}

// iam refuses an assertion that lives more than 60 s by its own clock.
const ASSERTION_LIFETIME_SECONDS = 45;
const CLIENT_ASSERTION_TYPE =
  'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

export class AgentSigner {
  constructor(
    private readonly master: Buffer,
    private readonly clock: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  /** The only way the master secret reaches this module. */
  static fromConfig(
    config: Pick<EngineConfig, 'agentKeyMasterSecret'>,
  ): AgentSigner {
    return new AgentSigner(config.agentKeyMasterSecret);
  }

  // One function decides which secret a tenant's keys derive from, so that
  // per-tenant secrets later change only this.
  private tenantSecretFor(tenantSlug: string): Buffer {
    void tenantSlug; // every tenant uses the master secret for now
    return this.master;
  }

  private keyFor(a: Omit<SigningAgent, 'subject' | 'kid'>): AgentKey {
    return deriveAgentKey({
      master: this.tenantSecretFor(a.tenantSlug),
      tenantSlug: a.tenantSlug,
      iamName: a.iamName,
      graphVersion: a.graphVersion,
      keyVersion: a.keyVersion,
    });
  }

  publicKeyFor(a: Omit<SigningAgent, 'subject' | 'kid'>): {
    publicJwk: AgentKey['publicJwk'];
    kid: string;
  } {
    const { publicJwk } = this.keyFor(a);
    return { publicJwk, kid: keyId(publicJwk) };
  }

  private assertion(a: SigningAgent, issuer: string): string {
    const iat = this.clock();
    const header = b64({
      alg: 'EdDSA',
      typ: 'client-authentication+jwt',
      kid: a.kid,
    });
    const claims = b64({
      iss: a.subject,
      sub: a.subject,
      aud: issuer,
      iat,
      exp: iat + ASSERTION_LIFETIME_SECONDS,
      jti: randomUUID(),
    });
    const signature = sign(
      null,
      Buffer.from(`${header}.${claims}`),
      this.keyFor(a).privateKey,
    );
    return `${header}.${claims}.${signature.toString('base64url')}`;
  }

  /** A 5-minute iam access token for the agent, for the application `iam.resource`. */
  async accessTokenFor(
    a: SigningAgent,
    iam: IamLogin,
    fetchImpl: typeof fetch = fetch,
  ): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: this.assertion(a, iam.issuer),
      resource: iam.resource,
    }).toString();
    let response: Response;
    try {
      response = await fetchImpl(`${iam.url.replace(/\/+$/, '')}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(iam.timeoutMs),
      });
    } catch {
      // The underlying error can quote request values: it is not forwarded.
      throw new SigningError('iam could not be reached', null);
    }
    if (!response.ok) {
      throw new SigningError(
        `iam refused the login (HTTP ${response.status})`,
        response.status,
      );
    }
    let token: unknown;
    try {
      token = ((await response.json()) as { access_token?: unknown })
        .access_token;
    } catch {
      token = undefined;
    }
    if (typeof token !== 'string' || token === '') {
      throw new SigningError(
        'iam answered without an access token',
        response.status,
      );
    }
    return token;
  }
}
