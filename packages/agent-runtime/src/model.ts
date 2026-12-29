import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { loadConfig, raceSignal, redact } from '@ledgerscout/chain-data';
import type { InputBudget, ModelReply, ModelRequest, RequestModel } from './types.js';
import { defaultLimits, inputSettings, thinkingOutputTokens } from './limits.js';
export const workspaceRoot = fileURLToPath(new URL('../../../', import.meta.url));
export class ModelError extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}
export type ReasoningEffort = 'low' | 'high' | 'max';
type ModelSettings = Partial<InputBudget> & { thinking?: boolean; reasoningEffort?: ReasoningEffort; maxOutputTokens?: number };
type ModelConfig = ModelSettings & { key: string; model: string };

function parseEffort(value: string): ReasoningEffort {
  if (value === 'low' || value === 'high' || value === 'max') return value;
  throw new Error('DEEPSEEK_REASONING_EFFORT must be low, high or max');
}

/** Only the effective, non-secret request settings may be exposed to the UI. */
export function deepSeekSettings(config: ModelSettings) {
  const thinking = config.thinking !== false;
  const reasoningEffort = parseEffort(config.reasoningEffort ?? 'high');
  const maxOutputTokens = config.maxOutputTokens ?? (thinking ? thinkingOutputTokens : 2000);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > defaultLimits.reservedOutputTokens)
    throw new Error(`Invalid model output limit: DEEPSEEK_MAX_TOKENS must be 1–${defaultLimits.reservedOutputTokens}`);
  return { thinking, reasoningEffort: thinking ? reasoningEffort : undefined, maxOutputTokens };
}

export function loadModelConfig(env = process.env): ModelConfig & { outputDirectory: string } {
  let local: Record<string, string | undefined> = {};
  try { local = parseEnv(readFileSync(join(workspaceRoot, '.env'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Unable to read local model configuration'); }
  const key = (env.DEEPSEEK_API_KEY ?? local.DEEPSEEK_API_KEY ?? '').trim();
  const model = env.DEEPSEEK_MODEL ?? local.DEEPSEEK_MODEL ?? 'deepseek-flash';
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(model)) throw new Error('DEEPSEEK_MODEL must be deepseek-flash or deepseek-v4-pro');
  const thinking = (env.DEEPSEEK_THINKING ?? local.DEEPSEEK_THINKING ?? 'enabled').trim().toLowerCase();
  if (thinking !== 'enabled' && thinking !== 'disabled') throw new Error('DEEPSEEK_THINKING must be enabled or disabled');
  const reasoningEffort = parseEffort((env.DEEPSEEK_REASONING_EFFORT ?? local.DEEPSEEK_REASONING_EFFORT ?? 'high').trim().toLowerCase());
  const limit = (name: string) => {
    const value = (env[name] ?? local[name])?.trim();
    if (value === undefined) return;
    if (!/^\d+$/.test(value)) throw new Error(name + ' must be an integer');
    return Number(value);
  };
  // Keep explicit overrides separate from the default window for each task.
  const input = { maxInputTokens: limit('LEDGERSCOUT_MAX_INPUT_TOKENS'),
    maxContextBytes: limit('LEDGERSCOUT_MAX_CONTEXT_BYTES') };
  inputSettings(input);
  const settings = deepSeekSettings({ thinking: thinking === 'enabled', reasoningEffort,
    maxOutputTokens: limit('DEEPSEEK_MAX_TOKENS') });
  return { key, model, ...settings, ...input, outputDirectory: join(workspaceRoot, 'runtime-results') };
}

export function loadRuntimeConfig(env = process.env) {
  return { ...loadModelConfig(env), chain: loadConfig(env) };
}

async function responseText(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const result = await raceSignal(reader.read(), signal);
      if (result.done) break;
      size += result.value.byteLength;
      if (size > 2_000_000) throw new ModelError('DeepSeek response is too large');
      chunks.push(result.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { await reader.cancel().catch(() => {}); }
}

function turnKey(m: Pick<ModelReply, 'toolCalls' | 'content'>) {
  return JSON.stringify([m.content, m.toolCalls ?? []]);
}

/** The local encoder never needs the provider's private continuation data. */
export function toDeepSeekPayload(request: ModelRequest, model: string, maxTokens?: number,
  thinking = true, history?: ReadonlyMap<string, string>, effort?: ReasoningEffort) {
  const structured = request.jsonObject && !request.tools.length;
  const { maxOutputTokens, reasoningEffort } = deepSeekSettings({ thinking, maxOutputTokens: maxTokens, reasoningEffort: effort });
  const limit = Math.min(maxOutputTokens, request.maxOutputTokens ?? maxOutputTokens);
  const messages = request.messages.map(m => {
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.callId };
    // Resumed checkpoints and locally scheduled tool calls have no retained provider state.
    const continuity = thinking && m.role === 'assistant' && (request.tools.length || m.toolCalls?.length)
      ? { reasoning_content: history?.get(turnKey(m)) ?? '' } : {};
    if (m.role === 'assistant' && m.toolCalls?.length) return { role: 'assistant', ...continuity, content: m.content || null,
      tool_calls: m.toolCalls.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments) } })) };
    return { role: m.role, content: m.content, ...continuity };
  });
  return { model, messages, stream: false, max_tokens: limit,
    thinking: { type: thinking ? 'enabled' : 'disabled' },
    ...(thinking ? { reasoning_effort: reasoningEffort } : {}),
    ...(structured ? { response_format: { type: 'json_object' } } : {}),
    ...(request.tools.length ? { tools: request.tools.map(t => ({ type: 'function', function: t })), tool_choice: 'auto' } : { tool_choice: 'none' }) };
}

export function createDeepSeekRequest(config: ModelConfig, fetcher: typeof fetch = fetch): RequestModel {
  if (!config.key || /\s|^(YOUR_|replace|insert|paste|<)/i.test(config.key)) throw new Error('Missing or invalid DEEPSEEK_API_KEY; configure it in the local project .env');
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(config.model)) throw new Error('Unsupported DeepSeek model');
  const { thinking, maxOutputTokens, reasoningEffort } = deepSeekSettings(config);
  const timeoutMs = thinking ? defaultLimits.modelTimeoutMs : 35_000;
  // Keep continuity out of replies, events, transcripts and persisted checkpoints.
  const loops = new WeakMap<object, Map<string, string>>();
  const send: RequestModel = async request => {
    request.signal?.throwIfAborted();
    if (request.maxOutputTokens !== undefined && (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1)) throw new ModelError('Invalid model output limit');
    const history = request.continuation && thinking
      ? loops.get(request.continuation) ?? new Map<string, string>() : undefined;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let response: Response; let text: string;
    try {
      response = await raceSignal(fetcher('https://api.deepseek.com/chat/completions', {
        method: 'POST', signal, redirect: 'error',
        headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(toDeepSeekPayload(request, config.model, maxOutputTokens, thinking, history, reasoningEffort)),
      }), signal);
      text = await responseText(response, signal);
    } catch (error) {
      if (error instanceof ModelError) throw error;
      if (request.signal?.aborted) throw new ModelError('DeepSeek request cancelled');
      throw new ModelError(signal.aborted ? 'DeepSeek request timeout' : 'DeepSeek network failure', true);
    }
    if (!response.ok) {
      const quota = /insufficient.*balance|quota|daily.*limit|monthly.*limit/i.test(text);
      throw new ModelError(quota ? 'DeepSeek quota exhausted' : `DeepSeek HTTP ${response.status}`,
        !quota && (response.status === 429 || response.status >= 500));
    }
    let body: any;
    try { body = JSON.parse(text); } catch { throw new ModelError('DeepSeek returned invalid JSON'); }
    const choice = body?.choices?.[0]; const message = choice?.message;
    if (!Array.isArray(body?.choices) || body.choices.length !== 1 || message?.role !== 'assistant' ||
      !(message.content === null || typeof message.content === 'string')) throw new ModelError('DeepSeek returned an invalid response');
    if (!['stop', 'length', 'tool_calls'].includes(choice.finish_reason)) throw new ModelError('DeepSeek generation did not complete', choice.finish_reason === 'insufficient_system_resource');
    const calls = message.tool_calls ?? [];
    if (!Array.isArray(calls) || calls.length > 128) throw new ModelError('DeepSeek returned invalid tool calls');
    const seen = new Set(request.messages.flatMap(m => m.toolCalls?.map(c => c.id) ?? []));
    const toolCalls = calls.map((call: any) => {
      if (typeof call?.id !== 'string' || !call.id || call.id.length > 200 || seen.has(call.id) || call.type !== 'function' ||
        typeof call.function?.name !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(call.function.name) ||
        typeof call.function.arguments !== 'string' || call.function.arguments.length > 16000) throw new ModelError('DeepSeek returned an invalid tool call');
      seen.add(call.id);
      let args;
      try { args = JSON.parse(call.function.arguments); } catch { throw new ModelError('DeepSeek returned malformed tool arguments'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ModelError('DeepSeek returned invalid tool arguments');
      return { id: call.id, name: call.function.name, arguments: args };
    });
    const reply: ModelReply = { content: message.content ?? '', toolCalls, truncated: choice.finish_reason === 'length' };
    if (body.usage && ['prompt_tokens', 'completion_tokens', 'total_tokens'].every(k => Number.isSafeInteger(body.usage[k]) && body.usage[k] >= 0)) {
      reply.usage = { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens, totalTokens: body.usage.total_tokens };
    }
    const safe = redact(reply, [config.key]) as ModelReply;
    if (history && request.continuation && typeof message.reasoning_content === 'string') {
      history.set(turnKey(safe), message.reasoning_content);
      loops.set(request.continuation, history);
    }
    return safe;
  };
  return Object.assign(send, { maxOutputTokens, timeoutMs, ...inputSettings(config) });
}
