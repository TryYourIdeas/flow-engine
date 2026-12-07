import { MemorySaver } from '@langchain/langgraph';
import { GraphInterpreter } from './graph-interpreter';
import { FakeLlmProvider } from './fake-llm-provider';
import type { GraphDefinition } from './graph-definition.types';
import type { LlmProviderPort } from './llm-provider.port';

class ThrowingLlmProvider implements LlmProviderPort {
  async *streamCompletion(): AsyncIterable<{ token: string }> {
    yield await Promise.resolve({ token: 'partial' });
    throw new Error('provider failed');
  }
}

describe('GraphInterpreter', () => {
  const singleLlmDefinition: GraphDefinition = {
    entryNodeId: 'llm-1',
    nodes: [
      {
        id: 'llm-1',
        type: 'llm',
        data: {
          systemPrompt: 'You are a helpful assistant.',
          provider: 'anthropic',
          model: 'claude-test',
          temperature: 0.7,
        },
      },
    ],
    edges: [],
    stateSchema: { fields: [] },
  };

  it('streams tokens from a single LLM node in order', async () => {
    const provider = new FakeLlmProvider(['Hi', ' there']);
    const interpreter = new GraphInterpreter(provider, new MemorySaver());

    const events: unknown[] = [];
    for await (const event of interpreter.run(singleLlmDefinition, 'run-1', {
      kind: 'start',
      input: 'Hello',
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      { kind: 'token', nodeId: 'llm-1', token: 'Hi' },
      { kind: 'token', nodeId: 'llm-1', token: ' there' },
    ]);
  });

  it('walks two chained LLM nodes in edge order', async () => {
    const provider = new FakeLlmProvider(['step']);
    const interpreter = new GraphInterpreter(provider, new MemorySaver());
    const definition: GraphDefinition = {
      entryNodeId: 'llm-1',
      nodes: [
        {
          id: 'llm-1',
          type: 'llm',
          data: {
            systemPrompt: 'first',
            provider: 'anthropic',
            model: 'claude-test',
            temperature: 0.5,
          },
        },
        {
          id: 'llm-2',
          type: 'llm',
          data: {
            systemPrompt: 'second',
            provider: 'anthropic',
            model: 'claude-test',
            temperature: 0.5,
          },
        },
      ],
      edges: [{ source: 'llm-1', target: 'llm-2' }],
      stateSchema: { fields: [] },
    };

    const events: unknown[] = [];
    for await (const event of interpreter.run(definition, 'run-2', {
      kind: 'start',
      input: 'Hello',
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      { kind: 'token', nodeId: 'llm-1', token: 'step' },
      { kind: 'token', nodeId: 'llm-2', token: 'step' },
    ]);
  });

  it('propagates an error thrown mid-stream by the LLM provider', async () => {
    const provider = new ThrowingLlmProvider();
    const interpreter = new GraphInterpreter(provider, new MemorySaver());

    const collect = async () => {
      const events: unknown[] = [];
      for await (const event of interpreter.run(singleLlmDefinition, 'run-3', {
        kind: 'start',
        input: 'Hello',
      })) {
        events.push(event);
      }
      return events;
    };

    await expect(collect()).rejects.toThrow('provider failed');
  });

  it('rejects a definition whose entryNodeId is not a real node', async () => {
    const provider = new FakeLlmProvider();
    const interpreter = new GraphInterpreter(provider, new MemorySaver());
    const definition: GraphDefinition = {
      entryNodeId: 'missing',
      nodes: [],
      edges: [],
      stateSchema: { fields: [] },
    };

    const collect = async () => {
      const events: unknown[] = [];
      for await (const event of interpreter.run(definition, 'run-4', {
        kind: 'start',
        input: 'hi',
      })) {
        events.push(event);
      }
      return events;
    };

    await expect(collect()).rejects.toThrow("Unknown entryNodeId 'missing'");
  });

  it('pauses on a form node and resumes with submitted field values in state', async () => {
    const provider = new FakeLlmProvider(['after-form']);
    const checkpointer = new MemorySaver();
    const interpreter = new GraphInterpreter(provider, checkpointer);
    const definition: GraphDefinition = {
      entryNodeId: 'form-1',
      nodes: [
        {
          id: 'form-1',
          type: 'form',
          data: {
            label: 'Approval',
            prompt: 'Please review and approve',
            assigneeMode: 'launcher',
            fields: [
              {
                key: 'approved',
                label: 'Approved?',
                type: 'boolean',
                required: true,
              },
            ],
          },
        },
        {
          id: 'llm-1',
          type: 'llm',
          data: {
            systemPrompt: 'continue',
            provider: 'anthropic',
            model: 'claude-test',
            temperature: 0.5,
          },
        },
      ],
      edges: [{ source: 'form-1', target: 'llm-1' }],
      stateSchema: { fields: [{ key: 'approved', type: 'boolean' }] },
    };

    const startEvents: unknown[] = [];
    for await (const event of interpreter.run(definition, 'run-form-1', {
      kind: 'start',
      input: 'Hello',
    })) {
      startEvents.push(event);
    }

    expect(startEvents).toEqual([
      {
        kind: 'interrupted',
        nodeId: 'form-1',
        prompt: 'Please review and approve',
        fields: [
          {
            key: 'approved',
            label: 'Approved?',
            type: 'boolean',
            required: true,
          },
        ],
        assigneeMode: 'launcher',
        assigneeUserId: undefined,
      },
    ]);

    const resumeEvents: unknown[] = [];
    for await (const event of interpreter.run(definition, 'run-form-1', {
      kind: 'resume',
      resumeValues: { approved: true },
    })) {
      resumeEvents.push(event);
    }

    expect(resumeEvents).toEqual([
      { kind: 'token', nodeId: 'llm-1', token: 'after-form' },
    ]);

    const tuple = await checkpointer.getTuple({
      configurable: { thread_id: 'run-form-1' },
    });
    expect(tuple?.checkpoint.channel_values.approved).toBe(true);
  });
  it("prefills a form node's fields with values already in the global state", async () => {
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider([]),
      new MemorySaver(),
    );
    const definition: GraphDefinition = {
      entryNodeId: 'form-1',
      nodes: [
        {
          id: 'form-1',
          type: 'form',
          data: {
            label: 'First',
            prompt: 'Step 1',
            assigneeMode: 'launcher',
            fields: [
              { key: 'name', label: 'Name', type: 'string', required: true },
            ],
          },
        },
        {
          id: 'form-2',
          type: 'form',
          data: {
            label: 'Second',
            prompt: 'Step 2',
            assigneeMode: 'launcher',
            fields: [
              { key: 'name', label: 'Name', type: 'string', required: true },
              { key: 'age', label: 'Age', type: 'number', required: false },
            ],
          },
        },
      ],
      edges: [{ source: 'form-1', target: 'form-2' }],
      stateSchema: {
        fields: [
          { key: 'name', type: 'string' },
          { key: 'age', type: 'number' },
        ],
      },
    };

    const firstRun = interpreter.run(definition, 'run-prefill', {
      kind: 'start',
      input: 'x',
    });
    while (!(await firstRun.next()).done) {
      // drain: the first form interrupts
    }
    const events: Array<{
      kind: string;
      fields?: Array<{ key: string; value?: unknown }>;
    }> = [];
    for await (const event of interpreter.run(definition, 'run-prefill', {
      kind: 'resume',
      resumeValues: { name: 'Ada' },
    })) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('interrupted');
    expect(events[0].fields).toEqual([
      {
        key: 'name',
        label: 'Name',
        type: 'string',
        required: true,
        value: 'Ada',
      },
      { key: 'age', label: 'Age', type: 'number', required: false },
    ]);
  });
});
