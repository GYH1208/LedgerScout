export type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
export type ChatMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'; content: string;
  callId?: string; name?: string; toolCalls?: ToolCall[];
};
export type ToolDefinition = { name: string; description: string; parameters: Record<string, unknown> };
export type RuntimeTool = ToolDefinition & {
  execute(args: Record<string, unknown>, callId: string, signal?: AbortSignal): Promise<unknown>;
};
export type ModelUsage = { inputTokens: number; outputTokens: number; totalTokens: number };
export type InputBudget = { maxInputTokens: number; maxContextBytes: number };
export type ModelRequest = {
  messages: ChatMessage[]; tools: ToolDefinition[]; signal?: AbortSignal; finalOnly?: boolean;
  maxOutputTokens?: number; jsonObject?: boolean;
  /** Local request metadata for optional context. Never serialized to the provider. */
  inputBudget?: InputBudget;
  skipMemory?: boolean;
  /** Opaque identity for one in-memory Pi loop. No provider state is stored on it. */
  continuation?: object;
};
export type ModelReply = { content: string; toolCalls?: ToolCall[]; usage?: ModelUsage; truncated?: boolean };
export type RequestModel = ((request: ModelRequest) => Promise<ModelReply>) & {
  readonly maxOutputTokens?: number;
  readonly timeoutMs?: number;
} & Partial<Readonly<InputBudget>>;
export type TokenCount = { tokens: number; method: 'local_tokenizer'; encoding: string; revision: string };
export type TokenCounter = (messages: ChatMessage[], tools: ToolDefinition[], signal?: AbortSignal) => Promise<TokenCount>;
export type EngineEvent = { type: string; [key: string]: unknown };
export type RunStatus = 'completed' | 'partial' | 'awaiting_user' | 'failed' | 'cancelled' | 'exhausted';
