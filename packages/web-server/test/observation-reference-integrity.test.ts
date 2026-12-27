import assert from 'node:assert/strict';
import test from 'node:test';
import type { Passage } from '../../equity-data/src/observation-types.js';
import * as evidence from '../src/observation-evidence.js';

function note(text: string): Passage {
  return {
    id: 'p_1',
    kind: 'note',
    sourceId: 'note_1',
    title: '结算记录',
    text,
    start: 0,
    hash: 'test',
    fetchedAt: '2026-12-26T00:00:00Z',
  };
}

for (const [text, quote] of [
  ['客户实际支付 0 元。', '客户实际支付'],
  ['客户实际支付零元。', '客户实际支付'],
  ['客户实际支付，金额为 0 元。', '客户实际支付'],
  ['客户支付 20 万美元。', '客户支付 20'],
  ['月度费用为 20 美元/人。', '月度费用为 20 美元'],
  ['费用为 20 美元／千次调用。', '费用为 20 美元'],
  ['费用为 20 美元/千次调用。', '费用为 20 美元/千次'],
  ['每位客户支付 20 元。', '客户支付 20 元'],
  ['按月计费，客户实际支付 20 元。', '客户实际支付 20 元'],
  ['客户支付 20 元，按次计价。', '客户支付 20 元'],
  ['客户计划支付 20 元。', '支付 20 元'],
  ['客户至少支付 20 元。', '支付 20 元'],
  ['The estimated payment was $20.', 'payment was $20'],
  ['The fee was $20, billed monthly.', 'The fee was $20'],
  ['成本下降 12%。', '成本下降 12'],
  ['费用上浮 15 个基点。', '费用上浮 15'],
  ['The customer paid zero dollars.', 'The customer paid'],
  ['The fee was $20 per active seat.', 'The fee was $20'],
  ['The fee was $20 per active seat.', '20 per active seat'],
  ['The customer paid $20, later credited in full.', 'The customer paid $20'],
  ['客户已付款，后来款项全额退回。', '客户已付款'],
  ['客户已付款，后已冲回。', '客户已付款'],
  ['费用或将减免，客户已支付。', '客户已支付。'],
] as const) {
  test('an economic quote cannot discard terms in ' + text + ' → ' + quote, () => {
    const passage = note(text);
    const refs = [{ passageId: passage.id, quote: text }];
    assert.deepEqual(evidence.checkRefs(refs, [passage]), refs);
    assert.throws(
      () => evidence.checkRefs([{ passageId: passage.id, quote }], [passage]),
      /INVALID_REFERENCE/
    );
  });
}

test('old literal citations stay readable without making clipped terms valid new evidence', () => {
  const passage = note('账单显示月度费用为 20 美元/人。');
  const refs = [{ passageId: passage.id, quote: '月度费用为 20 美元' }];
  assert.throws(() => evidence.checkRefs(refs, [passage]), /INVALID_REFERENCE/);
  assert.deepEqual(evidence.checkStoredRefs(refs, [passage]), refs);
  assert.equal(evidence.locateQuote(refs[0]!.quote, passage.text).index, 4);
  assert.throws(
    () => evidence.checkStoredRefs([{ passageId: passage.id, quote: '20 元' }], [passage]),
    /INVALID_REFERENCE/
  );
});
