export type Sample = {
  id: string;
  toolOK: boolean;
  factsOK: boolean;
  calc: boolean;
  correct: boolean;
  claims: number;
  valid: number;
  targets: number;
  hits: number;
  calls: number;
  repeats: number;
  tokens: number;
  unknown: number;
};
export function assess(rows: Sample[], base: Sample[]) {
  const n = rows.length;
  const sum = (fn: (row: Sample) => number) => rows.reduce((total, row) => total + fn(row), 0);
  const validRow = (r: Sample) =>
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    [r.toolOK, r.factsOK, r.calc, r.correct].every((v) => typeof v === 'boolean') &&
    [r.claims, r.valid, r.targets, r.hits, r.calls, r.repeats, r.tokens, r.unknown].every(
      (v) => Number.isSafeInteger(v) && v >= 0,
    ) &&
    r.valid <= r.claims &&
    r.hits <= r.targets &&
    r.repeats <= r.calls;
  const paired =
    n > 0 &&
    base.length === n &&
    new Set(rows.map((r) => r.id)).size === n &&
    rows.every((r, i) => base[i]?.id === r.id && base[i]?.calc === r.calc && base[i]?.targets === r.targets) &&
    [...base, ...rows].every(validRow);
  const measured = paired && [...base, ...rows].every((r) => r.unknown === 0 && r.tokens > 0);
  const tools = rows.filter((r) => r.toolOK).length;
  const calc = rows.filter((r) => r.calc),
    correct = calc.filter((r) => r.correct).length;
  const claims = sum((r) => r.claims),
    valid = sum((r) => r.valid);
  const targets = sum((r) => r.targets),
    hits = sum((r) => r.hits);
  const repeats = sum((r) => r.repeats),
    calls = sum((r) => r.calls);
  const before = base.reduce((s, r) => s + r.tokens, 0),
    after = sum((r) => r.tokens);
  const gates = {
    facts: rows.every((r) => r.factsOK),
    toolSelection: n > 0 && tools * 100 >= 95 * n,
    calculations: calc.length > 0 && correct === calc.length,
    citations: rows.every((r) => r.claims > 0 && r.valid === r.claims),
    retrieval: targets > 0 && hits * 100 >= 90 * targets,
    repeats: calls > 0 && repeats * 100 <= 5 * calls,
    tokens: measured && after * 100 <= 70 * before,
  };
  return {
    pass: paired && Object.values(gates).every(Boolean),
    gates,
    tools,
    n,
    correct,
    calculations: calc.length,
    claims,
    valid,
    hits,
    targets,
    repeats,
    calls,
    before,
    after,
    saving: measured ? 1 - after / before : null,
  };
}
