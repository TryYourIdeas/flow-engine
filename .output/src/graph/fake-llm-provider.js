"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FakeLlmProvider = void 0;
class FakeLlmProvider {
    tokens;
    constructor(tokens = ['Hello', ', ', 'world', '!']) {
        this.tokens = tokens;
    }
    async *streamCompletion() {
        for (const token of this.tokens) {
            yield await Promise.resolve({ token });
        }
    }
}
exports.FakeLlmProvider = FakeLlmProvider;
//# sourceMappingURL=fake-llm-provider.js.map