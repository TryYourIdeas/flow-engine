"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConfigError = exports.ENGINE_CONFIG = void 0;
exports.loadConfig = loadConfig;
exports.ENGINE_CONFIG = Symbol('ENGINE_CONFIG');
class ConfigError extends Error {
    variable;
    constructor(variable, reason) {
        super(`Invalid configuration: ${variable} ${reason}`);
        this.variable = variable;
        this.name = 'ConfigError';
    }
}
exports.ConfigError = ConfigError;
const DEFAULT_IAM_HTTP_TIMEOUT_MS = 10000;
const DEFAULT_LIFECYCLE_MAX_ATTEMPTS = 6;
const DEFAULT_LIFECYCLE_RETIRE_MAX_ATTEMPTS = 150;
function required(env, name) {
    const value = env[name]?.trim();
    if (!value)
        throw new ConfigError(name, 'is required but not set');
    return value;
}
function hexSecret(env, name) {
    const value = required(env, name);
    if (!/^[0-9a-fA-F]{64}$/.test(value)) {
        throw new ConfigError(name, 'must be exactly 64 hexadecimal characters');
    }
    return Buffer.from(value, 'hex');
}
function httpUrl(env, name) {
    const value = required(env, name);
    let parsed;
    try {
        parsed = new URL(value);
    }
    catch {
        throw new ConfigError(name, 'must be a valid http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ConfigError(name, 'must be a valid http(s) URL');
    }
    return value;
}
function positiveInt(env, name, fallback) {
    const raw = env[name]?.trim();
    if (!raw)
        return fallback;
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
        throw new ConfigError(name, 'must be a positive integer');
    }
    return Number(raw);
}
function loadConfig(env = process.env) {
    return {
        databaseUrl: required(env, 'DATABASE_URL'),
        agentKeyMasterSecret: hexSecret(env, 'AGENT_KEY_MASTER_SECRET'),
        tenantSecretKey: hexSecret(env, 'NUXT_TENANT_SECRET_ENCRYPTION_KEY'),
        iamUrl: httpUrl(env, 'IAM_URL'),
        iamClientId: required(env, 'IAM_CLIENT_ID'),
        iamHttpTimeoutMs: positiveInt(env, 'IAM_HTTP_TIMEOUT_MS', DEFAULT_IAM_HTTP_TIMEOUT_MS),
        lifecycleMaxAttempts: positiveInt(env, 'LIFECYCLE_JOB_MAX_ATTEMPTS', DEFAULT_LIFECYCLE_MAX_ATTEMPTS),
        lifecycleRetireMaxAttempts: positiveInt(env, 'LIFECYCLE_RETIRE_MAX_ATTEMPTS', DEFAULT_LIFECYCLE_RETIRE_MAX_ATTEMPTS),
    };
}
//# sourceMappingURL=config.js.map