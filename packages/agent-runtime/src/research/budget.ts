import { ceilings, type Depth } from './planning.js';
import { type BudgetLimits } from '../limits.js';
import type { BudgetState } from './contracts.js';
export class BudgetError extends Error {}
export class BudgetController {
  private state: BudgetState;
  private started = performance.now();
  constructor(
    readonly limits: BudgetLimits,
    saved?: BudgetState,
    depth?: Depth,
  ) {
    for (const [k, max] of Object.entries(ceilings(depth))) {
      const n = limits[k as keyof BudgetLimits];
      if (!Number.isSafeInteger(n) || n < 1 || n > max) throw Error(`Invalid research limit: ${k}`);
    }
    if (limits.reservedOutputTokens >= limits.maxContextTokens) throw Error('Invalid output reserve');
    this.state = saved
      ? { ...saved, elapsedMs: saved.elapsedMs + saved.reservedMs, reservedMs: 0 }
      : { models: 0, tools: 0, http: 0, elapsedMs: 0, reservedMs: 0 };
    if (
      saved &&
      (saved.models >= limits.maxModelRequests ||
        saved.tools > limits.maxToolCalls ||
        saved.http > limits.maxHttpRequests ||
        saved.elapsedMs + saved.reservedMs >= limits.runTimeoutMs)
    )
      throw new BudgetError('Saved research exceeds effective recovery limits');
  }
  reserve(kind: 'models' | 'tools' | 'http'): void {
    const max =
      kind === 'models'
        ? this.limits.maxModelRequests
        : kind === 'tools'
          ? this.limits.maxToolCalls
          : this.limits.maxHttpRequests;
    if (this.state[kind] >= max || this.snapshot().elapsedMs >= this.limits.runTimeoutMs)
      throw new BudgetError('Research budget exhausted');
    this.state[kind]++;
    this.state.reservedMs =
      kind === 'models' ? this.limits.modelTimeoutMs : kind === 'tools' ? this.limits.toolTimeoutMs : 0;
    this.state.reservedMs = Math.min(
      this.state.reservedMs,
      Math.max(0, this.limits.runTimeoutMs - this.snapshot().elapsedMs),
    );
  }
  settle(): void {
    this.state.reservedMs = 0;
  }
  snapshot(): BudgetState {
    return { ...this.state, elapsedMs: Math.ceil(this.state.elapsedMs + performance.now() - this.started) };
  }
  mustFinalize(): boolean {
    return (
      this.state.models >= this.limits.maxModelRequests - 1 || this.state.tools >= this.limits.maxToolCalls
    );
  }
}
