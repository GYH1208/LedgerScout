import type { RequestModel } from './types.js';

export const thinkingOutputTokens = 16_384;
const maxOutputTokens = 32_768;
const inputTokens = 10_000;

/** Shared runtime ceilings. Recovery can reduce these, never silently raise them. */
export const defaultLimits = { maxModelRequests: 15, maxToolCalls: 12, maxHttpRequests: 32,
  modelTimeoutMs: 150_000, toolTimeoutMs: 45000, runTimeoutMs: 300000, maxContextBytes: 24000,
  maxContextTokens: inputTokens + maxOutputTokens, reservedOutputTokens: maxOutputTokens, retryDelayMs: 1000 };
export type BudgetLimits = typeof defaultLimits;

/** A larger completion must not crowd out evidence or expand the input allowance. */
export function modelBudget(request: RequestModel, limits?: Partial<BudgetLimits>) {
  const reservedOutputTokens = limits?.reservedOutputTokens ?? request.maxOutputTokens ?? thinkingOutputTokens;
  return {
    modelTimeoutMs: request.timeoutMs ?? defaultLimits.modelTimeoutMs,
    reservedOutputTokens,
    maxContextTokens: inputTokens + reservedOutputTokens,
  };
}
