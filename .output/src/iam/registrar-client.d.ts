import type { EngineConfig } from '../config/config';
import type { AgentKey } from '../crypto/agent-keys';
export declare class IamCallError extends Error {
    readonly status: number | null;
    readonly transient: boolean;
    constructor(message: string, status: number | null, transient: boolean);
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
    kid: string | null;
    applications: string[];
}
export declare class IamRegistrarClient {
    private readonly logger;
    private readonly agentsUrl;
    private readonly timeoutMs;
    constructor(config: Pick<EngineConfig, 'iamUrl' | 'iamClientId' | 'iamHttpTimeoutMs'>);
    registerAgent(token: string, input: RegisterAgentInput): Promise<RegisteredAgent>;
    getAgent(token: string, agentId: string): Promise<IamAgent | null>;
    setApplications(token: string, agentId: string, applications: string[]): Promise<void>;
    revokeKey(token: string, agentId: string, kid: string, reason: string): Promise<'revoked' | 'already'>;
    removeAgent(token: string, agentId: string): Promise<'removed' | 'absent'>;
    private call;
    private describeNetworkError;
    private reasonFrom;
    private parseAgent;
    private unexpected;
    private fail;
    private debug;
}
