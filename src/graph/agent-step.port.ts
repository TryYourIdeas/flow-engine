/** A content block of a message: text, thinking, tool use or tool result, as in the Messages API. */
export type Block = { type: string; [key: string]: unknown };

/** One entry of the `messages` state channel. */
export interface ConversationEntry {
  role: 'user' | 'agent';
  /** Who wrote it: "run input", "form", or an agent node's name. */
  name?: string;
  /** The graph node that wrote it, for entries written by an Agent node. */
  node?: string;
  content: Block[];
}

export interface AgentStepResult {
  /** The agent's answer, appended to `output`. */
  reply: string;
  /** What the step added to the conversation, every message of it, marked with the node. */
  messages: ConversationEntry[];
}

/**
 * How a graph node asks for an agent step. The graph runs in a worker thread
 * and the step needs the main thread (database, secrets, Docker): the worker's
 * implementation sends a request message and waits for the answer.
 */
export interface AgentStepPort {
  run(nodeId: string, state: Record<string, unknown>): Promise<AgentStepResult>;
}
