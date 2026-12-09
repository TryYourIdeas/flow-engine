import { randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { EngineConfig } from '../config/config';
import { decryptTenantSecret } from '../crypto/tenant-secret';
import { agents, llmConfigs } from '../db/schema/tenant';
import type { TenantDbFactory } from '../db/tenantDb';
import type {
  AgentStepResult,
  ConversationEntry,
} from '../graph/agent-step.port';
import type { TenantRegistryService } from '../tenants/tenant-registry.service';
import { A2aError, sendMessage, waitReady } from './a2a-client';
import type { AgentSigner } from './agent-signer';
import { SigningError } from './agent-signer';
import { agentView } from './conversation';
import { fetchAgentPrompt, PromptFetchError } from './home-prompt.client';
import type {
  ContainerLauncherPort,
  RunningContainer,
} from './launcher/container-launcher';
import { fillVariables, PromptVariableError } from './prompt-variables';

export interface StepContext {
  schemaName: string;
  jobId: string;
  runId: string;
  graphId: string;
  graphVersion: number;
}

/** A failure with a code and a reason safe to store on the job: no secret, prompt, conversation or reply. */
export class AgentStepError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** Which call failed, for the log. */
    readonly call?: string,
    readonly status?: number | null,
  ) {
    super(message);
    this.name = 'AgentStepError';
  }
}

export interface AgentRow {
  name: string;
  iamName: string;
  description: string;
  status: string;
  subject: string | null;
  kid: string | null;
  keyVersion: number;
  promptVersion: number | null;
  llmConfigId: string | null;
  llmBaseUrl: string | null;
  llmModel: string | null;
}
export interface LlmConfigRow {
  id: string;
  baseUrl: string | null;
  encryptedApiKey: string;
}

/** The two reads a step makes from the run's tenant schema. */
export interface AgentStepStore {
  agent(
    schemaName: string,
    graphId: string,
    graphVersion: number,
    nodeId: string,
  ): Promise<AgentRow | null>;
  llmConfig(schemaName: string, id: string): Promise<LlmConfigRow | null>;
}

function pgCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  return typeof code === 'string' ? code : pgCode(cause);
}

export class DrizzleAgentStepStore implements AgentStepStore {
  constructor(private readonly tenantDb: TenantDbFactory) {}

  async agent(
    schemaName: string,
    graphId: string,
    graphVersion: number,
    nodeId: string,
  ): Promise<AgentRow | null> {
    try {
      const [row] = await this.tenantDb
        .getTenantDb(schemaName)
        .select({
          name: agents.name,
          iamName: agents.iamName,
          description: agents.description,
          status: agents.status,
          subject: agents.subject,
          kid: agents.kid,
          keyVersion: agents.keyVersion,
          promptVersion: agents.promptVersion,
          llmConfigId: agents.llmConfigId,
          llmBaseUrl: agents.llmBaseUrl,
          llmModel: agents.llmModel,
        })
        .from(agents)
        .where(
          and(
            eq(agents.graphId, graphId),
            eq(agents.graphVersion, graphVersion),
            eq(agents.nodeId, nodeId),
          ),
        );
      return row ?? null;
    } catch (error) {
      // 42703: undefined column, 42P01: undefined table. home has not migrated this tenant.
      if (pgCode(error) === '42703' || pgCode(error) === '42P01') {
        throw new AgentStepError(
          'the tenant has not been migrated for agent nodes',
          'NOT_MIGRATED',
        );
      }
      throw error;
    }
  }

  async llmConfig(
    schemaName: string,
    id: string,
  ): Promise<LlmConfigRow | null> {
    const [row] = await this.tenantDb
      .getTenantDb(schemaName)
      .select({
        id: llmConfigs.id,
        baseUrl: llmConfigs.baseUrl,
        encryptedApiKey: llmConfigs.encryptedApiKey,
      })
      .from(llmConfigs)
      .where(eq(llmConfigs.id, id));
    return row ?? null;
  }
}

interface Deps {
  config: EngineConfig;
  tenantDb?: TenantDbFactory;
  /** Defaults to reading the tenant schema through `tenantDb`. */
  store?: AgentStepStore;
  registry: Pick<TenantRegistryService, 'findSlug'>;
  signer: Pick<AgentSigner, 'accessTokenFor'>;
  launcher: ContainerLauncherPort;
  http?: {
    fetch?: typeof fetch;
    fetchPrompt?: typeof fetchAgentPrompt;
    waitReady?: typeof waitReady;
    sendMessage?: typeof sendMessage;
  };
}

const READY_TIMEOUT_MS = 30_000;

/** One Agent node step in the main thread (design 5.2). */
export class AgentStepService {
  private readonly logger = new Logger(AgentStepService.name);
  private readonly store: AgentStepStore;

  constructor(private readonly deps: Deps) {
    if (!deps.store && !deps.tenantDb) {
      throw new Error('AgentStepService needs a store or a tenant database');
    }
    this.store = deps.store ?? new DrizzleAgentStepStore(deps.tenantDb!);
  }

  private debug(message: string): void {
    if (process.env.NUXT_ADD_DEBUG_LOGS === 'true') {
      this.logger.log(`[debug] ${message}`);
    }
  }

  async run(
    ctx: StepContext,
    nodeId: string,
    state: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<AgentStepResult> {
    const settings = this.deps.config.agent;
    if (!settings) {
      throw new AgentStepError('agent nodes are not enabled', 'DISABLED');
    }
    const started = Date.now();
    const timeout = AbortSignal.timeout(settings.stepTimeoutSec * 1000);
    const combined = AbortSignal.any([signal, timeout]);
    // Every external call is raced against the abort, so a call that ignores
    // the signal cannot hold the step past its limit.
    const guard = <T>(work: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new Error('aborted'));
        // Handlers first, always: work is already running and its rejection
        // must not go unhandled when the step was aborted before this call.
        if (combined.aborted) onAbort();
        else combined.addEventListener('abort', onAbort, { once: true });
        work.then(
          (value) => {
            combined.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error: unknown) => {
            combined.removeEventListener('abort', onAbort);
            reject(error instanceof Error ? error : new Error('failed'));
          },
        );
      });

    let call = 'read';
    let agentId = '-';
    let container: RunningContainer | null = null;
    try {
      const row = await guard(
        this.store.agent(ctx.schemaName, ctx.graphId, ctx.graphVersion, nodeId),
      );
      if (!row || row.status !== 'registered') {
        throw new AgentStepError(
          'the agent is not registered',
          'AGENT_NOT_REGISTERED',
        );
      }
      if (
        row.promptVersion === null ||
        row.llmConfigId === null ||
        row.llmModel === null ||
        row.subject === null ||
        row.kid === null
      ) {
        throw new AgentStepError(
          'the agent has no prompt or model recorded: publish the flow again',
          'REPUBLISH_REQUIRED',
        );
      }
      agentId = `${row.iamName}-v${ctx.graphVersion}-0-0`;

      const llm = await guard(
        this.store.llmConfig(ctx.schemaName, row.llmConfigId),
      );
      if (!llm) {
        throw new AgentStepError(
          'the model configuration no longer exists: publish the flow again with another one',
          'LLM_CONFIG_MISSING',
        );
      }
      if ((llm.baseUrl || null) !== (row.llmBaseUrl || null)) {
        throw new AgentStepError(
          'the model configuration changed: publish the flow again',
          'REPUBLISH_REQUIRED',
        );
      }
      let apiKey: string;
      try {
        apiKey = decryptTenantSecret(
          llm.encryptedApiKey,
          this.deps.config.tenantSecretKey,
        );
      } catch {
        throw new AgentStepError(
          'the model key cannot be decrypted',
          'LLM_KEY_UNREADABLE',
        );
      }

      const slug = await guard(this.deps.registry.findSlug(ctx.schemaName));
      if (!slug) {
        throw new AgentStepError(
          'the tenant is not registered',
          'TENANT_UNKNOWN',
        );
      }
      const homeUrl = settings.homeTenantUrlTemplate.replaceAll(
        '{tenant}',
        slug,
      );
      this.debug(
        `step begins run=${ctx.runId} node=${nodeId} agent=${agentId}`,
      );

      call = 'login';
      const token = await guard(
        this.deps.signer.accessTokenFor(
          {
            tenantSlug: slug,
            iamName: row.iamName,
            graphVersion: ctx.graphVersion,
            keyVersion: row.keyVersion,
            subject: row.subject,
            kid: row.kid,
          },
          {
            url: this.deps.config.iamUrl,
            issuer: settings.iamIssuer,
            resource: homeUrl,
            timeoutMs: this.deps.config.iamHttpTimeoutMs,
          },
          this.deps.http?.fetch,
        ),
      );

      call = 'prompt';
      const prompt = await guard(
        (this.deps.http?.fetchPrompt ?? fetchAgentPrompt)(
          { homeUrl, token, timeoutMs: this.deps.config.iamHttpTimeoutMs },
          this.deps.http?.fetch,
        ),
      );
      if (prompt.version !== row.promptVersion) {
        throw new AgentStepError(
          'home served another prompt version than the one published',
          'PROMPT_VERSION_MISMATCH',
          'prompt',
        );
      }
      const systemPrompt = fillVariables(prompt.content, state);

      const entries = Array.isArray(state.messages)
        ? (state.messages as ConversationEntry[])
        : [];
      const view = agentView(entries, nodeId);
      const runSecret = randomBytes(32).toString('hex');

      call = 'start';
      const starting = this.deps.launcher.start({
        tenant: slug,
        agentId,
        description: row.description,
        systemPrompt,
        runSecret,
        apiKey,
        model: row.llmModel,
        baseUrl: row.llmBaseUrl || null,
        maxRunSec: settings.stepTimeoutSec + 60,
        debug: process.env.NUXT_ADD_DEBUG_LOGS === 'true',
      });
      try {
        container = await guard(starting);
      } catch (error) {
        // The step ended first: a container that still gets started must not stay.
        if (combined.aborted) {
          await starting
            .then((late) => this.deps.launcher.stop(late))
            .catch(() => undefined);
        }
        throw error;
      }
      this.debug(`container started id=${container.id}`);

      call = 'ready';
      await guard(
        (this.deps.http?.waitReady ?? waitReady)(container.address, {
          timeoutMs: READY_TIMEOUT_MS,
          signal: combined,
        }),
      );

      call = 'send';
      const outcome = await guard(
        (this.deps.http?.sendMessage ?? sendMessage)({
          baseUrl: container.address,
          secret: runSecret,
          text: view.message.text,
          author: view.message.author,
          history: view.history,
          runId: ctx.runId,
          nodeId,
          signal: combined,
          maxReplyBytes: settings.maxReplyBytes,
        }),
      );

      switch (outcome.state) {
        case 'completed': {
          this.logger.log(
            `agent step done: run=${ctx.runId} node=${nodeId} agent=${agentId} container=${container.id} image=${settings.image} duration=${Date.now() - started}ms outcome=completed`,
          );
          return {
            reply: outcome.result,
            messages: outcome.messages.map((m) => ({
              ...m,
              ...(m.role === 'agent' ? { name: row.name } : {}),
              node: nodeId,
            })),
          };
        }
        case 'input_required':
          throw new AgentStepError(
            'the agent asked for input, which is not supported yet',
            'INPUT_REQUIRED',
            'send',
          );
        case 'rejected':
          // The reason is model text that can quote the prompt: never stored or logged.
          throw new AgentStepError(
            'the agent rejected the request',
            'AGENT_REJECTED',
            'send',
          );
        case 'canceled':
          throw new AgentStepError(
            'the agent was canceled',
            outcome.code ?? 'CANCELED',
            'send',
          );
        case 'failed':
          throw new AgentStepError(
            `the agent failed (${outcome.code ?? 'FAILED'})`,
            outcome.code ?? 'FAILED',
            'send',
          );
        default:
          throw new AgentStepError(
            'the agent answered unexpectedly',
            'INTERNAL',
            'send',
          );
      }
    } catch (error) {
      const failure = this.classify(error, call, signal, timeout);
      this.logger.error(
        `agent step failed: run=${ctx.runId} node=${nodeId} agent=${agentId} container=${container?.id ?? '-'} image=${settings.image} duration=${Date.now() - started}ms outcome=${failure.code} call=${failure.call ?? call}${failure.status != null ? ` status=${failure.status}` : ''}`,
      );
      throw failure;
    } finally {
      if (container) {
        try {
          await this.deps.launcher.stop(container);
        } catch {
          this.logger.error(
            `container cleanup failed: run=${ctx.runId} node=${nodeId} container=${container.id}`,
          );
        }
      }
    }
  }

  /** Turns anything thrown into an AgentStepError whose message is safe to store. */
  private classify(
    error: unknown,
    call: string,
    signal: AbortSignal,
    timeout: AbortSignal,
  ): AgentStepError {
    if (signal.aborted) {
      return new AgentStepError('the step was stopped', 'ABORTED', call);
    }
    if (timeout.aborted) {
      return new AgentStepError('the step took too long', 'STEP_TIMEOUT', call);
    }
    if (error instanceof AgentStepError) return error;
    if (error instanceof PromptVariableError) {
      return new AgentStepError(error.message, 'PROMPT_VARIABLE', 'prompt');
    }
    if (error instanceof SigningError) {
      return new AgentStepError(
        'the agent could not log in to iam',
        'LOGIN_FAILED',
        'login',
        error.status,
      );
    }
    if (error instanceof PromptFetchError) {
      return new AgentStepError(
        'the prompt could not be read from home',
        'PROMPT_FETCH_FAILED',
        'prompt',
        error.status,
      );
    }
    if (error instanceof A2aError) {
      return new AgentStepError(
        `the agent call failed (${error.code ?? 'ERROR'})`,
        error.code ?? 'AGENT_CALL_FAILED',
        call,
      );
    }
    // Unknown errors can quote anything: only the kind of error is kept.
    return new AgentStepError(
      'the agent step failed unexpectedly',
      'INTERNAL',
      call,
    );
  }
}
