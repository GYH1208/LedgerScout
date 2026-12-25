import type { Case } from './v04-cases.js';
export const frozenCohort = 'ad99ecaab24141e1e2610bbbeb410ee5b14bd7dfd2b37933942588a279daac90';
export type Observation = {
  id: string;
  toolOK: boolean;
  factsOK: boolean;
  correct: boolean;
  claims: number;
  valid: number;
  hits: number;
  calls: number;
  repeats: number;
  unsupported: number;
  tokens: number;
  unknown: number;
};
export function scoreV4(tasks: Case[], rows: Observation[]) {
  const complete =
    tasks.length === 100 &&
    rows.length === 100 &&
    new Set(rows.map((r) => r.id)).size === 100 &&
    rows.every((r, i) => {
      const t = tasks[i]!;
      return (
        t.id === r.id &&
        [r.factsOK, r.correct, r.toolOK].every((v) => typeof v === 'boolean') &&
        [r.calls, r.claims, r.valid, r.hits, r.repeats, r.unsupported, r.tokens].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        ) &&
        r.calls > 0 &&
        r.repeats <= r.calls &&
        r.claims > 0 &&
        r.valid <= r.claims &&
        r.unsupported <= r.claims &&
        r.hits <= t.targets.length &&
        r.tokens > 0 &&
        r.unknown === 0
      );
    });
  const pairs = tasks.map((c, i) => ({ c, r: rows[i]! })).filter((p) => p.r);
  const old = pairs.filter((p) => p.c.split === 'regression'),
    hidden = pairs.filter((p) => p.c.split === 'holdout');
  const stats = (a: typeof pairs) => {
    const sum = (f: (p: (typeof pairs)[number]) => number) => a.reduce((n, p) => n + f(p), 0);
    const rate = (
      f: (p: (typeof pairs)[number]) => boolean,
      g: (p: (typeof pairs)[number]) => boolean = () => true,
    ) => a.filter((p) => g(p) && f(p)).length / a.filter(g).length;
    const tokens = sum((p) => p.r.tokens),
      claims = sum((p) => p.r.claims),
      calls = sum((p) => p.r.calls);
    return {
      n: a.length,
      tools: rate((p) => p.r.toolOK),
      calc: rate(
        (p) => p.r.correct,
        (p) => !!p.c.calc,
      ),
      citations: sum((p) => p.r.valid) / claims,
      retrieval: sum((p) => p.r.hits) / sum((p) => p.c.targets.length),
      repeats: sum((p) => p.r.repeats) / calls,
      complex: rate(
        (p) => p.r.factsOK,
        (p) => !!p.c.complex,
      ),
      conflict: rate(
        (p) => p.r.factsOK,
        (p) => p.c.verdict === '冲突',
      ),
      unsupported: sum((p) => p.r.unsupported) / claims,
      facts: sum((p) => +p.r.factsOK),
      claims,
      calls,
      tokens,
    };
  };
  const all = stats(pairs),
    holdout = stats(hidden),
    regression = stats(old);
  const gates = {
    complete: complete && old.length === 20 && hidden.length === 30,
    regression: regression.facts === 20,
    tools: all.tools >= 0.98,
    calc: all.calc === 1,
    citations: all.citations === 1,
    retrieval: all.retrieval >= 0.95,
    repeats: all.repeats <= 0.05,
    complex: all.complex >= 0.9,
    conflict: all.conflict >= 0.95,
    unsupported: all.unsupported <= 0.02,
    tokens: regression.tokens * 100 <= 44407 * 85,
  };
  return {
    pass: Object.values(gates).every(Boolean),
    gates,
    all,
    holdout,
    regression,
    saving: 1 - regression.tokens / 44407,
  };
}
