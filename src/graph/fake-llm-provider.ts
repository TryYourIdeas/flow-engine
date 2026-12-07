import type { LlmProviderPort } from './llm-provider.port';

export class FakeLlmProvider implements LlmProviderPort {
  constructor(
    private readonly tokens: string[] = ['Hello', ', ', 'world', '!'],
  ) {}

  async *streamCompletion(): AsyncIterable<{ token: string }> {
    for (const token of this.tokens) {
      yield await Promise.resolve({ token });
    }
  }
}
