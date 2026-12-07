import { KeyObject } from 'node:crypto';
export interface AgentKeyInput {
    master: Buffer;
    tenantSlug: string;
    iamName: string;
    graphVersion: number;
    keyVersion: number;
}
export interface AgentKey {
    privateKey: KeyObject;
    publicJwk: {
        kty: 'OKP';
        crv: 'Ed25519';
        x: string;
    };
}
export declare function deriveAgentKey(input: AgentKeyInput): AgentKey;
export declare function keyId({ x }: AgentKey['publicJwk']): string;
