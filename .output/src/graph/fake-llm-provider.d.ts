import type { LlmProviderPort } from './llm-provider.port';
export declare class FakeLlmProvider implements LlmProviderPort {
    private readonly tokens;
    constructor(tokens?: string[]);
    streamCompletion(): AsyncIterable<{
        token: string;
    }>;
}
