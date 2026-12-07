import { Logger } from '@nestjs/common';
import type { EngineConfig } from '../config/config';
import type { AgentKey } from '../crypto/agent-keys';

/**
 * Client for iam's registrar API (`/api/clients/:clientId/agents`), called
 * with a tenant's registrar token. The token never reaches a log line or an
 * error: underlying fetch errors are not forwarded (their messages can quote
 * header values) and text echoed by iam is redacted.
 */

const MAX_REASON_LENGTH = 300;
// The `data.message` of iam's own 404s (server/utils/agentApi.ts in iam).
const AGENT_NOT_FOUND = 'Agent not found.';
const KEY_NOT_FOUND = 'Key not found.';
// Visible ASCII only: anything else is not a legal bearer header value.
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;

export class IamCallError extends Error {
  constructor(
    message: string,
    /** HTTP status, or null when no answer was received. */
    public readonly status: number | null,
    /** True when retrying later may succeed. */
    public readonly transient: boolean,
  ) {
    super(message);
    this.name = 'IamCallError';
  }
}

export interface RegisterAgentInput {
  name: string;
  version: string;
  publicKey: AgentKey['publicJwk'];
  applications: string[];
}

export interface RegisteredAgent {
  agentId: string;
  subject: string;
  kid: string;
  created: boolean;
}

export interface IamAgent {
  agentId: string;
  subject: string;
  /** The newest key that is not revoked, if any. */
  kid: string | null;
  applications: string[];
}

interface IamCall {
  /** Short name used in logs and error messages. */
  operation: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path segments after `/agents`; each one is URL-encoded. */
  path: string[];
  body?: unknown;
  /** Which 404 to hand back to the caller instead of throwing. */
  accept404?: (text: string) => boolean;
}

interface IamAnswer {
  status: number;
  text: string;
}

/** The `data.message` of an h3 error body, or null for any other body. */
function dataMessage(text: string): string | null {
  try {
    const message = (
      JSON.parse(text) as { data?: { message?: unknown } } | null
    )?.data?.message;
    return typeof message === 'string' ? message : null;
  } catch {
    return null;
  }
}

function isIamNotFound(...messages: string[]): (text: string) => boolean {
  return (text) => messages.includes(dataMessage(text) ?? '');
}

export class IamRegistrarClient {
  private readonly logger = new Logger(IamRegistrarClient.name);
  private readonly agentsUrl: string;
  private readonly timeoutMs: number;

  constructor(
    config: Pick<EngineConfig, 'iamUrl' | 'iamClientId' | 'iamHttpTimeoutMs'>,
  ) {
    const base = config.iamUrl.replace(/\/+$/, '');
    this.agentsUrl = `${base}/api/clients/${encodeURIComponent(config.iamClientId)}/agents`;
    this.timeoutMs = config.iamHttpTimeoutMs;
  }

  /**
   * `created` is false when iam already had this exact registration (200).
   * A different key or application list for the same agent is a 409 error.
   */
  async registerAgent(
    token: string,
    input: RegisterAgentInput,
  ): Promise<RegisteredAgent> {
    const { kty, crv, x } = input.publicKey;
    const answer = await this.call(token, {
      operation: 'register agent',
      method: 'POST',
      path: [],
      body: {
        name: input.name,
        version: input.version,
        publicKey: { kty, crv, x },
        applications: input.applications,
      },
    });
    const agent = this.parseAgent('register agent', answer);
    if (agent.kid === null) {
      throw this.unexpected('register agent', answer.status);
    }
    return {
      agentId: agent.agentId,
      subject: agent.subject,
      kid: agent.kid,
      created: answer.status === 201,
    };
  }

  async getAgent(token: string, agentId: string): Promise<IamAgent | null> {
    const answer = await this.call(token, {
      operation: 'get agent',
      method: 'GET',
      path: [agentId],
      accept404: () => true,
    });
    return answer.status === 404 ? null : this.parseAgent('get agent', answer);
  }

  async setApplications(
    token: string,
    agentId: string,
    applications: string[],
  ): Promise<void> {
    await this.call(token, {
      operation: 'set applications',
      method: 'PUT',
      path: [agentId, 'applications'],
      body: { applications },
    });
  }

  /**
   * iam answers 200 also for a key that was already revoked; 'already' means
   * iam itself said it does not know the agent or the key. Any other 404
   * (proxy, wrong path) is an error: the key may still be live.
   */
  async revokeKey(
    token: string,
    agentId: string,
    kid: string,
    reason: string,
  ): Promise<'revoked' | 'already'> {
    const answer = await this.call(token, {
      operation: 'revoke key',
      method: 'POST',
      path: [agentId, 'keys', kid, 'revoke'],
      body: { reason },
      accept404: isIamNotFound(AGENT_NOT_FOUND, KEY_NOT_FOUND),
    });
    if (answer.status === 404) return 'already';
    // iam answers 200 with the agent. Anything else (wrong IAM_URL, a proxy)
    // proves nothing was revoked.
    if (
      answer.status !== 200 ||
      this.parseAgent('revoke key', answer).agentId !== agentId
    ) {
      throw this.unexpected('revoke key', answer.status);
    }
    return 'revoked';
  }

  /**
   * 'removed' only on iam's 204, 'absent' only on iam's own not-found answer,
   * as for `revokeKey`.
   */
  async removeAgent(
    token: string,
    agentId: string,
  ): Promise<'removed' | 'absent'> {
    const answer = await this.call(token, {
      operation: 'remove agent',
      method: 'DELETE',
      path: [agentId],
      accept404: isIamNotFound(AGENT_NOT_FOUND),
    });
    if (answer.status === 404) return 'absent';
    if (answer.status !== 204) {
      throw this.unexpected('remove agent', answer.status);
    }
    return 'removed';
  }

  private async call(token: string, call: IamCall): Promise<IamAnswer> {
    const { operation, method } = call;
    if (!HEADER_SAFE_TOKEN.test(token)) {
      throw this.fail(
        call,
        'the registrar token is not a valid header value',
        null,
        false,
      );
    }
    const url = [this.agentsUrl, ...call.path.map(encodeURIComponent)].join(
      '/',
    );
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
    };
    if (call.body !== undefined) headers['content-type'] = 'application/json';
    this.debug(`${operation}: ${method} ${url}`);

    let status: number | null = null;
    let text: string;
    try {
      const response = await fetch(url, {
        method,
        headers,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
        // A redirect is a misconfiguration; never follow it with the token.
        redirect: 'manual',
        // Also bounds reading the body.
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      throw this.fail(call, this.describeNetworkError(err), status, true);
    }

    this.debug(`${operation}: ${method} ${url} answered ${status}`);
    const ok = status >= 200 && status < 300;
    if (ok || (status === 404 && call.accept404?.(text))) {
      return { status, text };
    }

    const reason = this.reasonFrom(text, token);
    throw this.fail(
      call,
      `iam answered ${status}${reason ? `: ${reason}` : ''}`,
      status,
      status >= 500 || status === 429,
    );
  }

  /** Only the error's name and code: its message may quote request headers. */
  private describeNetworkError(err: unknown): string {
    const { name, cause } = (err ?? {}) as { name?: string; cause?: unknown };
    if (name === 'TimeoutError' || name === 'AbortError') {
      return `timed out after ${this.timeoutMs} ms`;
    }
    const code = (cause as { code?: unknown } | undefined)?.code;
    return typeof code === 'string'
      ? `network error (${code})`
      : 'network error';
  }

  /** The `data.message` of an iam error body, redacted and bounded. */
  private reasonFrom(text: string, token: string): string {
    const message = dataMessage(text);
    if (message === null) return '';
    return (
      message
        .replaceAll(token, '[redacted]')
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .slice(0, MAX_REASON_LENGTH)
    );
  }

  private parseAgent(operation: string, answer: IamAnswer): IamAgent {
    let body: Partial<Record<keyof IamAgent, unknown>> | null;
    try {
      body = JSON.parse(answer.text) as typeof body;
    } catch {
      throw this.unexpected(operation, answer.status);
    }
    const { agentId, subject, kid, applications } = body ?? {};
    if (
      typeof agentId !== 'string' ||
      typeof subject !== 'string' ||
      (typeof kid !== 'string' && kid !== null) ||
      !Array.isArray(applications) ||
      !applications.every((id) => typeof id === 'string')
    ) {
      throw this.unexpected(operation, answer.status);
    }
    return { agentId, subject, kid, applications };
  }

  private unexpected(operation: string, status: number): IamCallError {
    const message = `iam ${operation} failed: unexpected response body (status ${status})`;
    this.logger.warn(message);
    return new IamCallError(message, status, false);
  }

  private fail(
    call: IamCall,
    reason: string,
    status: number | null,
    transient: boolean,
  ): IamCallError {
    const message = `iam ${call.operation} failed: ${reason}`;
    const target = call.path.join('/') || '(new agent)';
    this.logger.warn(`${message} [target=${target} transient=${transient}]`);
    return new IamCallError(message, status, transient);
  }

  private debug(message: string): void {
    if (process.env.NUXT_ADD_DEBUG_LOGS === 'true') this.logger.log(message);
  }
}
