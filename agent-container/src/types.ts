export type TextBlock = { type: 'text'; text: string }
export type ThinkingBlock = { type: 'thinking'; thinking: string; signature: string }
export type RedactedThinkingBlock = { type: 'redacted_thinking'; data: string }
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: unknown }
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string | TextBlock[]; is_error?: boolean }
export type Block = TextBlock | ThinkingBlock | RedactedThinkingBlock | ToolUseBlock | ToolResultBlock

/** The history and transcript form. `agent` is this agent's own earlier messages; everything else is `user`. */
export type Entry = { role: 'user' | 'agent'; name?: string; content: Block[] }
export type Turn = { role: 'user' | 'assistant'; content: Block[] }

export type FormField = { key: string; label: string; type: 'string' | 'number' | 'boolean'; required: boolean; helpText?: string }
export type ErrorCode =
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_AUTH_FAILED'
  | 'MODEL_REQUEST_INVALID'
  | 'MODEL_RESPONSE_INVALID'
  | 'OUTPUT_TRUNCATED'
  | 'TIME_LIMIT'
  | 'AGENT_SHUTDOWN'
  | 'INTERNAL'
export type Outcome =
  | { kind: 'completed' }
  | { kind: 'needs_input'; question: string; fields?: FormField[] }
  | { kind: 'declined'; reason: string }
  | { kind: 'failed'; code: ErrorCode }
  | { kind: 'aborted' }

export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> }
export type CallRecord = { requestId: string | null; stopReason: string | null; usage: unknown; durationMs: number }
export type StepResult = { outcome: Outcome; messages: Entry[]; calls: CallRecord[]; tools: unknown[] }
export type ModelSettings = {
  provider: 'anthropic'
  model: string
  thinking: string | null
  thinkingBudget: number | null
  effort: string | null
  maxTokens: number
}

// The four places phase 4 plugs into.
export interface PromptSource {
  load(): Promise<string>
}
export interface ToolRegistry {
  list(): ToolSpec[]
}
export interface TokenSource {
  token(): Promise<string | null>
}
export interface ModelProvider {
  /** After `probe`, reports the `maxTokens` and `thinkingBudget` actually used. */
  settings(): ModelSettings
  /** Never rejects. */
  probe(): Promise<'ready' | 'auth_failed'>
  /** Never rejects. Waits for a `probe` that is still in progress. */
  run(input: { system: string; turns: Turn[]; tools: ToolSpec[]; signal: AbortSignal; onText(chunk: string): void }): Promise<StepResult>
}
