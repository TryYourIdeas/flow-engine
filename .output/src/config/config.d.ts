export declare const ENGINE_CONFIG: unique symbol;
export interface EngineConfig {
    databaseUrl: string;
    agentKeyMasterSecret: Buffer;
    tenantSecretKey: Buffer;
    iamUrl: string;
    iamClientId: string;
    iamHttpTimeoutMs: number;
    lifecycleMaxAttempts: number;
    lifecycleRetireMaxAttempts: number;
}
export declare class ConfigError extends Error {
    readonly variable: string;
    constructor(variable: string, reason: string);
}
export declare function loadConfig(env?: NodeJS.ProcessEnv): EngineConfig;
