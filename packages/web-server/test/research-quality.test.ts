import assert from 'node:assert/strict';
import test from 'node:test';
import { qualityReport, replayResearch } from '../scripts/research-quality.js';

test('a completed task may still miss figures, contradict itself, flip a signal or waste a retry', () => {
  const report = qualityReport([
    {
      id: 'observation',
      requests: 4,
      contradiction: true,
      wrongSignal: true,
      facts: { 'same-scope balance': false },
    },
    {
      id: 'finance',
      requests: 2,
      facts: { current: true, prior: false, difference: false },
      first: { current: true, prior: false, difference: false },
    },
    {
      id: 'improved',
      requests: 2,
      facts: { margin: true },
      first: { margin: false },
    },
  ]);
  assert.deepEqual(report.totals, {
    tasks: 3,
    requests: 8,
    requiredFigures: 5,
    missingFigures: 3,
    contradictions: 1,
    wrongSignals: 1,
    retries: 2,
    ineffectiveRetries: 1,
  });
  assert.deepEqual(report.tasks[1]!.missing, ['prior', 'difference']);
});

test('offline acceptance exercises both observation modes and financial correction without model access', async () => {
  const { totals } = qualityReport(await replayResearch());
  assert.ok(totals.tasks > 0 && totals.requiredFigures > 0 && totals.retries > 0);
  assert.equal(totals.missingFigures, 0);
  assert.equal(totals.contradictions, 0);
  assert.equal(totals.wrongSignals, 0);
  assert.equal(totals.ineffectiveRetries, 0);
});
