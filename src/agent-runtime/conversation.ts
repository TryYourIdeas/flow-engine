import type { Block, ConversationEntry } from '../graph/agent-step.port';

const CARRY_ON = 'Carry out your instructions.';
const CONTINUE = 'Continue.';

type ViewEntry = { role: 'user' | 'agent'; name?: string; content: Block[] };

export interface AgentView {
  /** Earlier conversation as the container takes it: the first entry is a `user` entry. */
  history: ViewEntry[];
  /** The new message of the step. */
  message: { text: string; author?: string };
}

const textOf = (blocks: Block[]) =>
  blocks
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');

/** The run input as the first entry of the conversation; null when it is blank. */
export function runInputEntry(input: unknown): ConversationEntry | null {
  if (typeof input !== 'string' || input.trim() === '') return null;
  return {
    role: 'user',
    name: 'run input',
    content: [{ type: 'text', text: input }],
  };
}

/** A submitted form, as one entry holding its values as JSON. */
export function formEntry(values: Record<string, unknown>): ConversationEntry {
  return {
    role: 'user',
    name: 'form',
    content: [{ type: 'text', text: JSON.stringify(values) }],
  };
}

/**
 * What the agent of node `nodeId` sees of the conversation (design 5.4): its
 * own entries as they are, other agents' answers as text from a named user,
 * everything else as it is. The newest foreign user entry is the new message.
 */
export function agentView(
  entries: ConversationEntry[],
  nodeId: string,
): AgentView {
  const view: Array<ViewEntry & { own: boolean }> = [];
  for (const entry of entries) {
    if (entry.node === nodeId) {
      view.push({ role: entry.role, content: entry.content, own: true });
    } else if (entry.role === 'agent') {
      const content = entry.content.filter((b) => b.type === 'text');
      if (content.length > 0) {
        view.push({ role: 'user', name: entry.name, content, own: false });
      }
    } else {
      // Another node's tool results answer calls this agent never saw.
      const content = entry.content.filter((b) => b.type === 'text');
      if (content.length > 0) {
        view.push({
          role: 'user',
          ...(entry.name ? { name: entry.name } : {}),
          content,
          own: false,
        });
      }
    }
  }

  if (view.length === 0) {
    return { history: [], message: { text: CARRY_ON } };
  }

  const strip = (e: ViewEntry & { own: boolean }): ViewEntry => ({
    role: e.role,
    ...(e.name ? { name: e.name } : {}),
    content: e.content,
  });
  const last = view[view.length - 1];
  let history: ViewEntry[];
  let message: AgentView['message'];
  if (last.role === 'user' && !last.own) {
    history = view.slice(0, -1).map(strip);
    message = {
      text: textOf(last.content),
      ...(last.name ? { author: last.name } : {}),
    };
  } else {
    history = view.map(strip);
    message = { text: CONTINUE };
  }
  if (history.length > 0 && history[0].role === 'agent') {
    history = [
      { role: 'user', content: [{ type: 'text', text: CARRY_ON }] },
      ...history,
    ];
  }
  return { history, message };
}

/**
 * Splits a reply into `token` messages that each stay within `maxBytes` once
 * JSON encoded (PostgreSQL notifications carry about 8,000 bytes). Measured on
 * the encoded form, so escapes and multi-byte characters count in full.
 */
export function splitForNotify(
  nodeId: string,
  text: string,
  maxBytes: number,
): Array<{ kind: 'token'; nodeId: string; token: string }> {
  const overhead = Buffer.byteLength(
    JSON.stringify({ kind: 'token', nodeId, token: '' }),
  );
  const budget = maxBytes - overhead;
  const chunks: Array<{ kind: 'token'; nodeId: string; token: string }> = [];
  let current = '';
  let size = 0;
  for (const char of text) {
    // The encoded size of one character inside a JSON string.
    const encoded = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (size + encoded > budget && current !== '') {
      chunks.push({ kind: 'token', nodeId, token: current });
      current = '';
      size = 0;
    }
    current += char;
    size += encoded;
  }
  if (current !== '') chunks.push({ kind: 'token', nodeId, token: current });
  return chunks;
}
