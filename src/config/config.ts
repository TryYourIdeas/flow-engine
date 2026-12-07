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
  };
}
