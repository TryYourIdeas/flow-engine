import { hostname } from 'node:os';

/**
 * Boot-time configuration for flow-engine. `loadConfig` validates every
 * variable and throws a ConfigError naming the offending variable. Error
 * messages never contain the supplied value, so secrets cannot leak into logs.
 */
export const ENGINE_CONFIG = Symbol('ENGINE_CONFIG');

export interface EngineConfig {
  databaseUrl: string;
  /** 32 bytes decoded from 64 hex characters (AGENT_KEY_MASTER_SECRET). */
  agentKeyMasterSecret: Buffer;
  /** 32 bytes decoded from 64 hex characters (NUXT_TENANT_SECRET_ENCRYPTION_KEY). */
  tenantSecretKey: Buffer;
  iamUrl: string;
  iamClientId: string;
  iamHttpTimeoutMs: number;
  lifecycleMaxAttempts: number;
  lifecycleRetireMaxAttempts: number;
  /** Null unless AGENT_NODES_ENABLED=true. */
  agent: AgentConfig | null;
}

/** Settings for running Agent nodes (design 5.1). */
export interface AgentConfig {
  image: string;
  dockerSocket: string;
  runDir: string;
  /** Name of this engine, on everything it creates. One process per name on a server. */
  instance: string;
  stepTimeoutSec: number;
  maxReplyBytes: number;
  memoryBytes: number;
  cpus: number;
  pidsLimit: number;
  /** e.g. https://{tenant}.tryyourideas.com */
  homeTenantUrlTemplate: string;
  iamIssuer: string;
}

export class ConfigError extends Error {
  constructor(
    public readonly variable: string,
    reason: string,
  ) {
    super(`Invalid configuration: ${variable} ${reason}`);
    this.name = 'ConfigError';
  }
}

const DEFAULT_IAM_HTTP_TIMEOUT_MS = 10000;
const DEFAULT_LIFECYCLE_MAX_ATTEMPTS = 6;
// About 24 hours of waiting: until a retire job succeeds the keys stay live.
const DEFAULT_LIFECYCLE_RETIRE_MAX_ATTEMPTS = 150;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(name, 'is required but not set');
  return value;
}

function hexSecret(env: NodeJS.ProcessEnv, name: string): Buffer {
  const value = required(env, name);
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new ConfigError(name, 'must be exactly 64 hexadecimal characters');
  }
  return Buffer.from(value, 'hex');
}

function httpUrl(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(name, 'must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(name, 'must be a valid http(s) URL');
  }
  return value;
}

function positiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new ConfigError(name, 'must be a positive integer');
  }
  return Number(raw);
}

function homeTemplate(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  const reject = () =>
    new ConfigError(name, 'must be an https URL containing {tenant}');
  if (!value.includes('{tenant}')) throw reject();
  let parsed: URL;
  try {
    parsed = new URL(value.replaceAll('{tenant}', 'tenant'));
  } catch {
    throw reject();
  }
  const local =
    parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost');
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw reject();
  }
  return value;
}

/**
 * The agent settings, or null when Agent nodes are not enabled (then none of
 * them is read). `uid` is a parameter so that the root refusal is testable.
 */
export function loadAgentConfig(
  env: NodeJS.ProcessEnv,
  uid: number | undefined = process.getuid?.(),
): AgentConfig | null {
  const enabled = env.AGENT_NODES_ENABLED?.trim() ?? '';
  if (enabled !== '' && enabled !== 'true' && enabled !== 'false') {
    // A typo must not silently leave agent nodes off.
    throw new ConfigError('AGENT_NODES_ENABLED', 'must be true or false');
  }
  if (enabled !== 'true') return null;
  if (uid === 0) {
    throw new ConfigError(
      'AGENT_NODES_ENABLED',
      'cannot be enabled while the engine runs as root',
    );
  }
  const instance = env.AGENT_ENGINE_INSTANCE?.trim() || hostname();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(instance)) {
    // It becomes part of folder, network and container names.
    throw new ConfigError(
      'AGENT_ENGINE_INSTANCE',
      'must be 1 to 32 letters, digits, - or _',
    );
  }
  return {
    image: required(env, 'AGENT_IMAGE'),
    dockerSocket: env.AGENT_DOCKER_SOCKET?.trim() || '/var/run/docker.sock',
    runDir: required(env, 'AGENT_RUN_DIR'),
    instance,
    stepTimeoutSec: positiveInt(env, 'AGENT_STEP_TIMEOUT_SEC', 300),
    maxReplyBytes: positiveInt(env, 'AGENT_MAX_REPLY_BYTES', 262144),
    memoryBytes: positiveInt(env, 'AGENT_MEMORY_BYTES', 536870912),
    cpus: positiveInt(env, 'AGENT_CPUS', 1),
    pidsLimit: positiveInt(env, 'AGENT_PIDS_LIMIT', 256),
    homeTenantUrlTemplate: homeTemplate(env, 'HOME_TENANT_URL_TEMPLATE'),
    iamIssuer: httpUrl(env, 'IAM_ISSUER'),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    agentKeyMasterSecret: hexSecret(env, 'AGENT_KEY_MASTER_SECRET'),
    tenantSecretKey: hexSecret(env, 'NUXT_TENANT_SECRET_ENCRYPTION_KEY'),
    iamUrl: httpUrl(env, 'IAM_URL'),
    iamClientId: required(env, 'IAM_CLIENT_ID'),
    iamHttpTimeoutMs: positiveInt(
      env,
      'IAM_HTTP_TIMEOUT_MS',
      DEFAULT_IAM_HTTP_TIMEOUT_MS,
    ),
    lifecycleMaxAttempts: positiveInt(
      env,
      'LIFECYCLE_JOB_MAX_ATTEMPTS',
      DEFAULT_LIFECYCLE_MAX_ATTEMPTS,
    ),
    lifecycleRetireMaxAttempts: positiveInt(
      env,
      'LIFECYCLE_RETIRE_MAX_ATTEMPTS',
      DEFAULT_LIFECYCLE_RETIRE_MAX_ATTEMPTS,
    ),
    agent: loadAgentConfig(env),
  };
}
