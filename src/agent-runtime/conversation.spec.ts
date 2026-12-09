import type { ConversationEntry } from '../graph/agent-step.port';
import {
  agentView,
  formEntry,
  runInputEntry,
  splitForNotify,
} from './conversation';

const text = (t: string) => ({ type: 'text', text: t });
const user = (t: string, name?: string): ConversationEntry => ({
  role: 'user',
  ...(name ? { name } : {}),
  content: [text(t)],
});
const agent = (
  node: string,
  name: string,
  ...blocks: ConversationEntry['content']
): ConversationEntry => ({
  role: 'agent',
  node,
  name,
  content: blocks,
});

describe('runInputEntry and formEntry', () => {
  it.each([['  '], [''], [undefined], [5], [null]])(
    'gives no entry for %p',
    (input) => {
      expect(runInputEntry(input)).toBeNull();
    },
  );

  it('writes the run input as a user entry named "run input"', () => {
    expect(runInputEntry('hi')).toEqual({
      role: 'user',
      name: 'run input',
      content: [{ type: 'text', text: 'hi' }],
    });
  });

  it('writes the form values as JSON, named "form"', () => {
    expect(formEntry({ a: 1 })).toEqual({
      role: 'user',
      name: 'form',
      content: [{ type: 'text', text: '{"a":1}' }],
    });
  });
});

describe('agentView', () => {
  it('uses the newest user entry as the message and the rest as history', () => {
    const view = agentView(
      [user('first', 'run input'), user('second', 'form')],
      'n1',
    );
    expect(view.message).toEqual({ text: 'second', author: 'form' });
    expect(view.history).toEqual([
      { role: 'user', name: 'run input', content: [text('first')] },
    ]);
  });

  it("shows another agent's text as a user entry with its name, and makes it the message when newest", () => {
    const entries = [
      user('start', 'run input'),
      agent(
        'a',
        'intake',
        { type: 'thinking', thinking: 'private', signature: 's' },
        text('A says'),
      ),
    ];
    const view = agentView(entries, 'b');
    expect(view.message).toEqual({ text: 'A says', author: 'intake' });
    expect(view.history).toEqual([
      { role: 'user', name: 'run input', content: [text('start')] },
    ]);
  });

  it("shows no tool_result of another node's transcript: it would answer a call the agent cannot see", () => {
    const entries = [
      user('start', 'run input'),
      agent('a', 'intake', text('partial'), {
        type: 'tool_use',
        id: 't1',
        name: 'x',
        input: {},
      }),
      {
        role: 'user',
        node: 'a',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'cut' }],
      } as ConversationEntry,
    ];
    const view = agentView(entries, 'b');
    expect(JSON.stringify(view)).not.toContain('tool_result');
    expect(JSON.stringify(view)).not.toContain('tool_use');
  });

  it('drops another agent entry that has no text', () => {
    const entries = [
      user('start', 'run input'),
      agent('a', 'intake', { type: 'tool_use', id: 't', name: 'x', input: {} }),
    ];
    const view = agentView(entries, 'b');
    expect(view.message.text).toBe('start');
    expect(view.history).toEqual([]);
  });

  it('keeps the roles and blocks of its own earlier entries, without node and name', () => {
    const own: ConversationEntry[] = [
      agent(
        'n1',
        'me',
        { type: 'thinking', thinking: 't', signature: 's' },
        { type: 'tool_use', id: 'u1', name: 'request_input', input: {} },
      ),
      {
        role: 'user',
        node: 'n1',
        content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' }],
      },
      agent('n1', 'me', text('done')),
    ];
    const view = agentView([user('go', 'run input'), ...own], 'n1');
    expect(view.message.text).toBe('Continue.');
    expect(view.history).toHaveLength(4);
    expect(view.history[1]).toEqual({
      role: 'agent',
      content: [
        { type: 'thinking', thinking: 't', signature: 's' },
        { type: 'tool_use', id: 'u1', name: 'request_input', input: {} },
      ],
    });
    expect(view.history[2].role).toBe('user');
    for (const entry of view.history) {
      expect(entry).not.toHaveProperty('node');
    }
  });

  it('uses "Continue." when the newest entry is from another agent that wrote only non-text, or its own', () => {
    expect(
      agentView([user('x'), agent('n1', 'me', text('r'))], 'n1').message,
    ).toEqual({
      text: 'Continue.',
    });
  });

  it('says to carry out the instructions with an empty view, and sends no history', () => {
    expect(agentView([], 'n1')).toEqual({
      history: [],
      message: { text: 'Carry out your instructions.' },
    });
  });

  it('starts a history that would begin with an agent entry with a user entry', () => {
    const view = agentView(
      [agent('n1', 'me', text('r')), user('now', 'form')],
      'n1',
    );
    expect(view.message).toEqual({ text: 'now', author: 'form' });
    expect(view.history[0]).toEqual({
      role: 'user',
      content: [text('Carry out your instructions.')],
    });
    expect(view.history[1].role).toBe('agent');
  });
});

describe('splitForNotify', () => {
  const MAX = 1000;
  const samples: Array<[string, string]> = [
    ['ascii', 'a'.repeat(5000)],
    ['emoji', '🌍'.repeat(1500)],
    ['control characters', '\u0000'.repeat(1500)],
    ['quotes and backslashes', '"\\'.repeat(1500)],
    ['multi-byte letters', 'é€'.repeat(1500)],
  ];

  it.each(samples)(
    'keeps every message within the limit and loses nothing: %s',
    (_n, value) => {
      const chunks = splitForNotify('node-1', value, MAX);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk).toMatchObject({ kind: 'token', nodeId: 'node-1' });
        expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThanOrEqual(
          MAX,
        );
      }
      expect(chunks.map((c) => c.token).join('')).toBe(value);
    },
  );

  it('never splits a surrogate pair', () => {
    for (const chunk of splitForNotify('n', '🌍'.repeat(500), MAX)) {
      expect(chunk.token).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }
  });

  it('gives no chunk for empty text and one for short text', () => {
    expect(splitForNotify('n', '', MAX)).toEqual([]);
    expect(splitForNotify('n', 'hi', MAX)).toEqual([
      { kind: 'token', nodeId: 'n', token: 'hi' },
    ]);
  });
});
