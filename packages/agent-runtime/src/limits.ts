/** Shared runtime ceilings. Recovery can reduce these, never silently raise them. */
export const defaultLimits = { maxModelRequests: 15, maxToolCalls: 12, maxHttpRequests: 32,
  modelTimeoutMs: 35000, toolTimeoutMs: 45000, runTimeoutMs: 300000, maxContextBytes: 24000,
  maxContextTokens: 12000, reservedOutputTokens: 2000, retryDelayMs: 1000 };
export type BudgetLimits = typeof defaultLimits;
