import assert from 'node:assert/strict';
import test from 'node:test';
import type { Passage } from '../../equity-data/src/observation-types.js';
import {
  checkRefs,
  checkStoredRefs,
  locateQuote,
  materialSentences,
} from '../src/observation-evidence.js';

function note(text: string): Passage {
  return {
    id: 'p_1',
    sourceId: 'note_1',
    kind: 'note',
    text,
    title: '账单',
    start: 0,
    fetchedAt: '2026-12-26T00:00:00Z',
    hash: 'fixture',
  };
}

test('a selected second sentence is validated and highlighted at its whole, exact source span', () => {
  for (const [first, second] of [
    ['甲公司代客户实际付款。', '客户实际付款。'],
    ['乙方不允许客户实际付款。', '客户实际付款。'],
    ['🧾 合同约定客户实际支付 20 元。\r\n  ', '客户实际支付 20\r\n元。'],
    ['实际支付  20 元。', '实际支付 20 元。'],
    ['实际付款 20 元\n', '实际付款 20 元 实际付款 20 元'],
  ] as const) {
    const passage = note(first + second);
    const quote = materialSentences(passage.text)[1]!;
    assert.equal(quote, second);
    const refs = checkRefs([{ passageId: passage.id, quote }], [passage]);
    assert.deepEqual(refs, [{ passageId: passage.id, quote: second }]);
    assert.deepEqual(checkStoredRefs(refs, [passage]), refs);
    const hit = locateQuote(refs[0]!.quote, passage.text);
    assert.deepEqual(hit, { index: first.length, quote: second });
    assert.equal(passage.text.slice(hit.index, hit.index + hit.quote.length), second);
  }
});

test('repeated whole sentences use the first full occurrence, never an earlier fragment', () => {
  const lead = '甲公司代客户实际付款。';
  const quote = '客户实际付款。';
  assert.deepEqual(locateQuote(quote, lead + quote + quote), { index: lead.length, quote });
});

test('partial repeats cannot bypass a negation or a wrapped price qualifier', () => {
  for (const [text, quote] of [
    ['乙方不允许客户实际付款。甲公司代客户实际付款。', '客户实际付款。'],
    ['客户实际付款，但随后已全额退款。客户实际付款，费用已冲回。', '客户实际付款'],
    ['客户实际支付 20 美元\r\n/人。', '客户实际支付 20 美元'],
  ] as const) {
    const passage = note(text);
    assert.throws(() => checkRefs([{ passageId: passage.id, quote }], [passage]), /INVALID_REFERENCE/);
  }
  const quote = '客户实际支付 20 美元';
  const passage = note(quote + '\r\n/人。');
  const refs = [{ passageId: passage.id, quote }];
  assert.deepEqual(checkStoredRefs(refs, [passage]), refs);
  assert.deepEqual(locateQuote(quote, passage.text), { index: 0, quote });
});
