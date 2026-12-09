import { MemorySaver } from '@langchain/langgraph';
import { GraphInterpreter, type InterpreterEvent } from './graph-interpreter';
import type { AgentStepPort, ConversationEntry } from './agent-step.port';
import { agentView } from '../agent-runtime/conversation';
import { FakeLlmProvider } from './fake-llm-provider';
import type { GraphDefinition, GraphNode } from './graph-definition.types';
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

describe('GraphInterpreter: Agent nodes', () => {
  const text = (value: string) => [{ type: 'text', text: value }];

  class FakePort implements AgentStepPort {
    calls: Array<{ nodeId: string; state: Record<string, unknown> }> = [];
    failWith: Error | null = null;
    delays: Record<string, number> = {};
    constructor(private readonly names: Record<string, string> = {}) {}
    async run(nodeId: string, state: Record<string, unknown>) {
      this.calls.push({ nodeId, state });
      await new Promise((resolve) =>
        setTimeout(resolve, this.delays[nodeId] ?? 0),
      );
      if (this.failWith) throw this.failWith;
      const name = this.names[nodeId] ?? nodeId;
      const reply = `reply of ${name}.`;
      return {
        reply,
        messages: [
          {
            role: 'agent' as const,
            name,
            node: nodeId,
            content: text(reply),
          },
        ],
      };
    }
  }

  const agent = (id: string, name: string): GraphNode => ({
    id,
    type: 'agent',
    data: { name, description: `${name} agent` },
  });
  const form: GraphNode = {
    id: 'f',
    type: 'form',
    data: {
      label: 'Form',
      prompt: 'Fill',
      assigneeMode: 'launcher',
      fields: [
        { key: 'color', label: 'Color', type: 'string', required: true },
      ],
    },
  };
  const definition = (
    nodes: GraphNode[],
    edges: Array<[string, string]>,
  ): GraphDefinition => ({
    entryNodeId: nodes[0].id,
    nodes,
    edges: edges.map(([source, target]) => ({ source, target })),
    stateSchema: { fields: [{ key: 'color', type: 'string' }] },
  });

  async function drain(
    interpreter: GraphInterpreter,
    def: GraphDefinition,
    runId: string,
    input: Parameters<GraphInterpreter['run']>[2],
  ) {
    const events: InterpreterEvent[] = [];
    for await (const event of interpreter.run(def, runId, input)) {
      events.push(event);
    }
    return events;
  }
  const finalState = async (saver: MemorySaver, runId: string) => {
    const tuple = await saver.getTuple({ configurable: { thread_id: runId } });
    return tuple!.checkpoint.channel_values;
  };
  const start = (input: string) => ({ kind: 'start' as const, input });

  it('lets a second agent see what the first answered, and appends both replies to output', async () => {
    const saver = new MemorySaver();
    const port = new FakePort({ a: 'intake', b: 'review' });
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider(),
      saver,
      port,
    );
    const def = definition(
      [agent('a', 'intake'), agent('b', 'review')],
      [['a', 'b']],
    );

    await drain(interpreter, def, 'r1', start('please check'));

    expect(port.calls.map((c) => c.nodeId)).toEqual(['a', 'b']);
    expect(port.calls[0].state.messages).toEqual([
      { role: 'user', name: 'run input', content: text('please check') },
    ]);
    const seenByB = port.calls[1].state.messages as ConversationEntry[];
    expect(seenByB.map((m) => m.node ?? m.name)).toEqual(['run input', 'a']);
    expect(agentView(seenByB, 'b').message).toEqual({
      text: 'reply of intake.',
      author: 'intake',
    });
    const state = await finalState(saver, 'r1');
    expect(state.output).toBe('reply of intake.reply of review.');
    expect(
      (state.messages as ConversationEntry[]).map((m) => m.node ?? m.name),
    ).toEqual(['run input', 'a', 'b']);
  });

  it('starts the conversation empty when the run input is blank', async () => {
    const port = new FakePort();
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider(),
      new MemorySaver(),
      port,
    );
    await drain(
      interpreter,
      definition([agent('a', 'a')], []),
      'r2',
      start('   '),
    );
    expect(port.calls[0].state.messages).toEqual([]);
  });

  it('lets parallel agents each see the conversation as it was, in a stable order', async () => {
    const outcomes = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const saver = new MemorySaver();
      const port = new FakePort();
      port.delays = {
        b: Math.floor(Math.random() * 15),
        c: Math.floor(Math.random() * 15),
      };
      const interpreter = new GraphInterpreter(
        new FakeLlmProvider(),
        saver,
        port,
      );
      const def = definition(
        [agent('a', 'a'), agent('b', 'b'), agent('c', 'c')],
        [
          ['a', 'b'],
          ['a', 'c'],
        ],
      );
      await drain(interpreter, def, `p${i}`, start('go'));
      for (const call of port.calls.filter((c) => c.nodeId !== 'a')) {
        expect(
          (call.state.messages as ConversationEntry[]).map(
            (m) => m.node ?? m.name,
          ),
        ).toEqual(['run input', 'a']);
      }
      const state = await finalState(saver, `p${i}`);
      outcomes.add(
        JSON.stringify([
          state.output,
          (state.messages as ConversationEntry[]).map((m) => m.node ?? m.name),
        ]),
      );
    }
    expect(outcomes.size).toBe(1);
  });

  it('keeps the conversation over a form pause and does not run the finished agent again', async () => {
    const saver = new MemorySaver();
    const port = new FakePort();
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider(),
      saver,
      port,
    );
    const def = definition(
      [agent('a', 'a'), form, agent('b', 'b')],
      [
        ['a', 'f'],
        ['f', 'b'],
      ],
    );

    const first = await drain(interpreter, def, 'r3', start('go'));
    expect(first.some((e) => e.kind === 'interrupted')).toBe(true);
    expect(port.calls.map((c) => c.nodeId)).toEqual(['a']);

    await drain(interpreter, def, 'r3', {
      kind: 'resume',
      resumeValues: { color: 'blue' },
    });
    expect(port.calls.map((c) => c.nodeId)).toEqual(['a', 'b']);
    const seenByB = port.calls[1].state.messages as ConversationEntry[];
    expect(seenByB.map((m) => m.node ?? m.name)).toEqual([
      'run input',
      'a',
      'form',
    ]);
    expect(seenByB[2].content).toEqual(text('{"color":"blue"}'));
    const state = await finalState(saver, 'r3');
    expect(state.color).toBe('blue');
  });

  it('leaves flows without Agent nodes exactly as they were', async () => {
    const saver = new MemorySaver();
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider(),
      saver,
      new FakePort(),
    );
    const def = definition([form], []);
    await drain(interpreter, def, 'r4', start('go'));
    await drain(interpreter, def, 'r4', {
      kind: 'resume',
      resumeValues: { color: 'red' },
    });
    const state = await finalState(saver, 'r4');
    expect(state.color).toBe('red');
    expect(state).not.toHaveProperty('messages');
  });

  it('refuses an Agent node when no port was given', async () => {
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider(),
      new MemorySaver(),
    );
    await expect(
      drain(interpreter, definition([agent('a', 'a')], []), 'r5', start('go')),
    ).rejects.toThrow('agent nodes are not enabled');
  });

  it('fails the run with the error of the step', async () => {
    const port = new FakePort();
    port.failWith = new Error('agent step failed: AGENT_REJECTED');
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider(),
      new MemorySaver(),
      port,
    );
    await expect(
      drain(interpreter, definition([agent('a', 'a')], []), 'r6', start('go')),
    ).rejects.toThrow('agent step failed: AGENT_REJECTED');
  });

  it('publishes a long reply as several token events that fit a notification and join to the reply', async () => {
    const long = '🌍 "quoted" \\ '.repeat(1500);
    const port: AgentStepPort = {
      run: (nodeId) =>
        Promise.resolve({
          reply: long,
          messages: [{ role: 'agent', node: nodeId, content: text(long) }],
        }),
    };
    const interpreter = new GraphInterpreter(
      new FakeLlmProvider(),
      new MemorySaver(),
      port,
    );
    const events = await drain(
      interpreter,
      definition([agent('a', 'a')], []),
      'r7',
      start('go'),
    );
    const tokens = events.filter((e) => e.kind === 'token');
    expect(tokens.length).toBeGreaterThan(1);
    for (const event of tokens) {
      expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(
        8000,
      );
    }
    expect(tokens.map((e) => (e as { token: string }).token).join('')).toBe(
      long,
    );
  });
});
