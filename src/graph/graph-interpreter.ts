import {
  StateGraph,
  Annotation,
  START,
  END,
  interrupt,
  Command,
  isInterrupted,
  INTERRUPT,
  type BaseCheckpointSaver,
} from '@langchain/langgraph';
import type {
  GraphDefinition,
  GraphNode,
  StateField,
  FormField,
} from './graph-definition.types';
import type { LlmProviderPort } from './llm-provider.port';
import type { AgentStepPort, ConversationEntry } from './agent-step.port';
import {
  formEntry,
  runInputEntry,
  splitForNotify,
} from '../agent-runtime/conversation';

// A notification carries about 8,000 bytes; a token message stays well inside.
const NOTIFY_CHUNK_BYTES = 6000;

export interface FormInterruptPayload {
  nodeId: string;
  prompt: string;
  fields: FormField[];
  assigneeMode: 'launcher' | 'specific_user';
  assigneeUserId?: string;
}

export type InterpreterEvent =
  | { kind: 'token'; nodeId: string; token: string }
  | ({ kind: 'interrupted' } & FormInterruptPayload);

export interface InterpreterStartInput {
  kind: 'start';
  input: string;
}

export interface InterpreterResumeInput {
  kind: 'resume';
  resumeValues: Record<string, unknown>;
}

export type InterpreterInput = InterpreterStartInput | InterpreterResumeInput;

type NodeHandler = (state: Record<string, unknown>) => unknown;

// The graph's shape (which nodes/channels exist) is determined entirely by
// runtime JSON (GraphDefinition), not known at compile time, so LangGraph JS's
// generic fluent-builder types can't follow it. These two interfaces describe
// only the part of StateGraph used below.
interface DynamicGraphBuilder {
  addNode(id: string, handler: NodeHandler): DynamicGraphBuilder;
  addEdge(source: string, target: string): DynamicGraphBuilder;
  compile(options: { checkpointer: BaseCheckpointSaver }): DynamicGraph;
}

interface DynamicGraph {
  invoke(
    input: unknown,
    config: { configurable: { thread_id: string } },
  ): Promise<unknown>;
}

function buildStateAnnotation(fields: StateField[], hasAgents: boolean) {
  const spec: Record<string, unknown> = {
    input: Annotation<string>(),
    output: Annotation<string>({
      reducer: (existing: string, update: string) => existing + update,
      default: () => '',
    }),
  };
  for (const field of fields) {
    spec[field.key] = Annotation<unknown>();
  }
  if (hasAgents) {
    // The conversation: written by the run input, form nodes and Agent nodes,
    // appended to rather than replaced. A declared field of this name gives way.
    spec.messages = Annotation<ConversationEntry[]>({
      reducer: (existing: ConversationEntry[], update: ConversationEntry[]) =>
        existing.concat(update),
      default: () => [],
    });
  }
  return Annotation.Root(spec as never);
}

function buildNodeHandler(
  node: GraphNode,
  llmProvider: LlmProviderPort,
  events: InterpreterEvent[],
  agentStep: AgentStepPort | undefined,
  hasAgents: boolean,
): NodeHandler {
  if (node.type === 'agent') {
    return async (state: Record<string, unknown>) => {
      if (!agentStep) throw new Error('agent nodes are not enabled');
      const { reply, messages } = await agentStep.run(node.id, state);
      for (const chunk of splitForNotify(node.id, reply, NOTIFY_CHUNK_BYTES)) {
        events.push(chunk);
      }
      return { output: reply, messages };
    };
  }

  if (node.type === 'llm') {
    return async (state: Record<string, unknown>) => {
      let output = '';
      for await (const { token } of llmProvider.streamCompletion({
        systemPrompt: node.data.systemPrompt,
        model: node.data.model,
        temperature: node.data.temperature,
        input: state.input as string,
      })) {
        events.push({ kind: 'token', nodeId: node.id, token });
        output += token;
      }
      return { output };
    };
  }

  if (node.type === 'form') {
    return (state: Record<string, unknown>) => {
      // Prefill each field with what the global state already holds for it
      // (e.g. values submitted by an earlier form step).
      const fields = node.data.fields.map((field) =>
        state[field.key] === undefined
          ? field
          : { ...field, value: state[field.key] },
      );
      const resumeValues = interrupt<
        FormInterruptPayload,
        Record<string, unknown>
      >({
        nodeId: node.id,
        prompt: node.data.prompt,
        fields,
        assigneeMode: node.data.assigneeMode,
        assigneeUserId: node.data.assigneeUserId,
      });
      // Only a flow with Agent nodes has the conversation channel.
      return hasAgents
        ? { ...resumeValues, messages: [formEntry(resumeValues)] }
        : resumeValues;
    };
  }

  throw new Error(`Unsupported node type '${(node as GraphNode).type}'`);
}

export class GraphInterpreter {
  constructor(
    private readonly llmProvider: LlmProviderPort,
    private readonly checkpointer: BaseCheckpointSaver,
    private readonly agentStep?: AgentStepPort,
  ) {}

  async *run(
    definition: GraphDefinition,
    runId: string,
    input: InterpreterInput,
  ): AsyncGenerator<InterpreterEvent> {
    if (!definition.nodes.some((n) => n.id === definition.entryNodeId)) {
      throw new Error(`Unknown entryNodeId '${definition.entryNodeId}'`);
    }

    const events: InterpreterEvent[] = [];
    const hasAgents = definition.nodes.some((n) => n.type === 'agent');
    const stateAnnotation = buildStateAnnotation(
      definition.stateSchema.fields,
      hasAgents,
    );
    let graph = new StateGraph(
      stateAnnotation,
    ) as unknown as DynamicGraphBuilder;

    for (const node of definition.nodes) {
      graph = graph.addNode(
        node.id,
        buildNodeHandler(
          node,
          this.llmProvider,
          events,
          this.agentStep,
          hasAgents,
        ),
      );
    }

    graph = graph.addEdge(START, definition.entryNodeId);
    const hasOutgoing = new Set(definition.edges.map((e) => e.source));
    for (const edge of definition.edges) {
      graph = graph.addEdge(edge.source, edge.target);
    }
    for (const node of definition.nodes) {
      if (!hasOutgoing.has(node.id)) {
        graph = graph.addEdge(node.id, END);
      }
    }

    const compiled = graph.compile({ checkpointer: this.checkpointer });
    const config = { configurable: { thread_id: runId } };
    const runInput = input.kind === 'start' ? runInputEntry(input.input) : null;
    const invokeInput =
      input.kind === 'start'
        ? {
            input: input.input,
            ...(hasAgents && runInput ? { messages: [runInput] } : {}),
          }
        : new Command({ resume: input.resumeValues });

    const result = await compiled.invoke(invokeInput, config);

    for (const event of events) {
      yield event;
    }

    if (isInterrupted<FormInterruptPayload>(result)) {
      const payload = result[INTERRUPT][0]?.value;
      if (!payload) {
        throw new Error('graph interrupted with no payload');
      }
      yield { kind: 'interrupted', ...payload };
    }
  }
}
