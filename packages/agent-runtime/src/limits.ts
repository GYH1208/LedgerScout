import type { InputBudget, RequestModel } from './types.js';

export const thinkingOutputTokens = 16_384;
const maxOutputTokens = 32_768;
const maxInputTokens = 65_536;
const maxContextBytes = 131_072;

/** Deployment defaults are separate from the hard ceilings used to validate saved runs. */
export function inputSettings(config: Partial<InputBudget> = {}): InputBudget {
  const tokens = config.maxInputTokens ?? 32_000;
  const bytes = config.maxContextBytes ?? 96_000;
  if (!Number.isSafeInteger(tokens) || tokens < 4096 || tokens > maxInputTokens)
    throw Error('LEDGERSCOUT_MAX_INPUT_TOKENS must be an integer from 4096 to 65536');
  if (!Number.isSafeInteger(bytes) || bytes < 8192 || bytes > maxContextBytes)
    throw Error('LEDGERSCOUT_MAX_CONTEXT_BYTES must be an integer from 8192 to 131072');
  return { maxInputTokens: tokens, maxContextBytes: bytes };
}

/** Shared runtime ceilings. Recovery can reduce these, never silently raise them. */
export const defaultLimits = { maxModelRequests: 15, maxToolCalls: 12, maxHttpRequests: 32,
  modelTimeoutMs: 150_000, toolTimeoutMs: 45000, runTimeoutMs: 300000, maxContextBytes,
  maxContextTokens: maxInputTokens + maxOutputTokens, reservedOutputTokens: maxOutputTokens, retryDelayMs: 1000 };
export type BudgetLimits = typeof defaultLimits;
export type ModelBudget = Pick<BudgetLimits, 'modelTimeoutMs' | 'reservedOutputTokens' | 'maxContextTokens' | 'maxContextBytes'>;

export function inputBudget(limits: ModelBudget): InputBudget {
  return { maxInputTokens: limits.maxContextTokens - limits.reservedOutputTokens, maxContextBytes: limits.maxContextBytes };
}

export function validModelBudget(limits: ModelBudget) {
  return (['modelTimeoutMs', 'reservedOutputTokens', 'maxContextTokens', 'maxContextBytes'] as const).every(key =>
    Number.isSafeInteger(limits[key]) && limits[key] > 0 && limits[key] <= defaultLimits[key]) &&
    limits.reservedOutputTokens < limits.maxContextTokens && inputBudget(limits).maxInputTokens <= maxInputTokens;
}

/** Clip input and output separately. A smaller completion on resume cannot release extra input. */
export function modelBudget(request: RequestModel, limits?: Partial<ModelBudget>, saved?: ModelBudget): ModelBudget {
  const configured = inputSettings(request);
  const reserve = limits?.reservedOutputTokens ?? request.maxOutputTokens ?? thinkingOutputTokens;
  const current = {
    modelTimeoutMs: limits?.modelTimeoutMs ?? request.timeoutMs ?? defaultLimits.modelTimeoutMs,
    reservedOutputTokens: reserve,
    maxContextTokens: limits?.maxContextTokens ?? configured.maxInputTokens + reserve,
    maxContextBytes: limits?.maxContextBytes ?? configured.maxContextBytes,
  };
  if (!validModelBudget(current) || (saved && !validModelBudget(saved))) throw Error('Invalid model budget');
  const frozen = saved ?? current;
  const reservedOutputTokens = Math.min(reserve, frozen.reservedOutputTokens);
  return {
    modelTimeoutMs: Math.min(current.modelTimeoutMs, frozen.modelTimeoutMs),
    reservedOutputTokens,
    maxContextTokens: Math.min(configured.maxInputTokens, inputBudget(current).maxInputTokens,
      inputBudget(frozen).maxInputTokens) + reservedOutputTokens,
    maxContextBytes: Math.min(configured.maxContextBytes, current.maxContextBytes, frozen.maxContextBytes),
  };
}
