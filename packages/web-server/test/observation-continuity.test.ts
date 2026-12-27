import assert from 'node:assert/strict';
import test from 'node:test';
import { verify, question, initial, current, signal } from './fixtures/continuity.js';

for (const strategy of ['single', 'roles'] as const) {
  test(strategy + ' keeps an explicitly cited denial visible and withholds both the trend and the recommendation', async () => {
    const previous = await verify(initial, { strategy });
    const denial = '甲团队二季度没有实际付款。';
    const job = await verify(current + denial, {
      strategy,
      previous,
      second: 'contra',
      reply: { decision: 'investigate', claim: '我怀疑同合同同席位下甲团队本季实际付款并未增加。' },
    });
    const { comparison, brief } = job.explore!;
    assert.equal(comparison!.direction, 'insufficient');
    assert.equal(comparison!.current?.quote, current);
    assert.equal(comparison!.conflict?.quote, denial);
    assert.equal(brief!.decision, 'defer');
    assert.deepEqual(brief!.contra, ['challenge:0']);
    assert.match(brief!.rationale, /冲突|未付/);
    assert.equal(brief!.signal.supports, previous.explore!.brief!.signal.supports);
  });

  test(strategy + ' carries the confirmed test across a year boundary and a third bill without guessing the prior trend', async () => {
    const previous = await verify('丙团队本合同席位不变，2025年第四季度实际付款1.2万元。', {
      strategy,
      question: '合同和席位不变时，丙团队的季度实际付款有没有增加？该如何复核？',
      reply: {
        claim: '我预计合同与席位条件不变时，丙团队季度实际付款较上一期未增加。',
        signal: {
          ...signal,
          subject: '丙团队',
          period: '相邻季度',
          supports: '季度实际付款较上一期未增加',
          weakens: '季度实际付款较上一期增加',
        },
      },
    });
    const first = previous.explore!.brief!;
    assert.equal(first.signalWarning, undefined);
    assert.equal(first.signal.period, '下季度');
    assert.equal(first.decision, 'defer');
    const next = await verify('丙团队本合同席位不变，2026年第一季度实际付款1.5万元。', {
      strategy,
      previous,
      reply: {
        decision: 'investigate',
        claim: '我预计本地核算将显示丙团队同合同同席位下本季实付环比方向为增加。',
        rationale: '本季有实付凭据，故不暂缓。',
        signal: {
          ...signal,
          subject: '丙团队',
          period: '本季账单齐备时',
          supports: '同口径本季实付高于已有上期记录',
          weakens: '同口径本季实付低于已有上期记录',
        },
      },
    });
    const { brief, comparison } = next.explore!;
    assert.equal(comparison!.direction, 'supports');
    assert.equal(brief!.decision, 'investigate');
    assert.match(brief!.rationale, /金额增加/);
    assert.deepEqual(brief!.signal, first.signal);
    assert.doesNotMatch(brief!.claim!, /才能判断/);
    const third = await verify('丙团队本合同席位不变，2026年第二季度实际付款1.4万元。', {
      strategy,
      previous: next,
      reply: { rationale: '上一季度的付款原句尚缺，暂缓。' },
    });
    assert.equal(third.explore!.comparison!.direction, 'weakens');
    assert.match(third.explore!.brief!.rationale, /金额减少/);
    assert.deepEqual(third.explore!.brief!.signal, first.signal);
  });
}

test('explicit zero, signed, grouped and non-numeric conflicting amounts veto either quarter', async () => {
  const previous = await verify(initial);
  for (const statement of [
    '最终实际付款为零元。',
    '另一笔实付为六十元。',
    '最终实付为￥60。',
    '付款未发生。',
    '款项分文未付。',
    '款项扣款失败。',
    '付款后来被银行驳回。',
    '收款凭证不成立。',
    '实付不存在。',
    '这个金额是暂估金额。',
    '款项已全额原路退至客户账户。',
    '款项已全部退清。',
    '银行拒付。',
    '最终结算金额是1,100元。',
    '最终账单金额为-100元。',
    '最终账单金额为负100元。',
    '本次付款只是预计值。',
  ]) {
    const other = '甲团队二季度' + statement;
    const now = await verify(current + '\n' + other, { previous });
    assert.equal(now.explore!.comparison!.direction, 'insufficient', other);
    const past = await verify(initial + '\n' + other.replace('二季', '一季'));
    const next = await verify(current, { previous: past, priorSignal: signal });
    assert.equal(next.explore!.comparison!.direction, 'insufficient', statement);
    assert.equal(next.explore!.comparison!.conflict, undefined);
  }
});

test('scope changes survive line breaks and hidden vetoes do not turn into citations', async () => {
  const previous = await verify(initial);
  for (const statement of [
    '口径已调整。',
    '口径已经改变。',
    '合同已更换。',
    '席位数从10个调整为20个。',
    '二季度席位数已由十个变为十二个。',
    '已改为按次数计价。',
  ]) {
    for (const separator of ['', '\n']) {
      const result = await verify(current + separator + statement, { previous, reply: { decision: 'investigate' } });
      assert.ok(['not-comparable', 'insufficient'].includes(result.explore!.comparison!.direction), statement);
      assert.equal(result.explore!.brief!.decision, 'defer', statement);
    }
  }
  for (const past of [true, false]) {
    const hidden = '\n私有附言，口径已调整。';
    const before = past ? await verify(initial + hidden) : previous;
    const result = await verify(current + (past ? '' : hidden), {
      previous: before,
      priorSignal: signal,
      reply: { decision: 'investigate' },
    });
    const { comparison, brief } = result.explore!;
    assert.ok(['not-comparable', 'insufficient'].includes(comparison!.direction));
    assert.equal(brief!.decision, 'defer');
    assert.equal(comparison!.conflict, undefined);
    assert.doesNotMatch(JSON.stringify([comparison, brief, result.gaps]), /私有附言/);
  }
});

test('independent and negated adjustments do not block matching bills', async () => {
  const previous = await verify(initial);
  for (const extra of [
    '乙团队二季度没有实际付款。',
    '乙团队二季度最终实际付款为零元。',
    '乙团队二季度最终实付0元。',
    '乙团队二季度退款率为5%。',
    '乙团队二季度付款口径已变更。',
    '乙团队二季度账单已经重述。',
    '甲团队二季度退款金额为0元。',
    '甲团队二季度实付为￥100元。',
    '甲团队二季度未发生重述。',
    '甲团队二季度没有发生过退款。',
    '甲团队二季度实际付款未增加。',
    '甲团队二季度席位数未变化。',
    '甲团队二季度口径未调整。',
    '甲团队二季度未调整结算范围。',
    '甲团队二季度未被冲销。',
    '甲团队三季度没有实际付款。',
  ]) {
    const job = await verify(current + '\n' + extra, { previous });
    assert.equal(job.explore!.comparison!.direction, 'supports', extra);
  }
});

test('a separate deposit refund does not invalidate a specified fee but cannot be ignored for a total', async () => {
  const previous = await verify('甲团队云测服务费一季度实际付款80元。', {
    question: '甲团队云测服务费季度实际付款有没有增加？',
  });
  const bill = '甲团队云测服务费二季度实际付款100元。';
  for (const [other, expected] of [
    ['甲团队二季度保证金已退回。', 'supports'],
    ['甲团队二季度保证金30元已全额退还。', 'supports'],
    ['甲团队二季度已全额退还保证金30元。', 'supports'],
    ['次日已全额退还押金。', 'supports'],
    ['次日甲团队已全额退回保证金。', 'supports'],
    ['甲团队二季度服务费已退回。', 'insufficient'],
    ['次日该笔款项已全额退回。', 'insufficient'],
    ['甲团队二季度保证金和云测服务费已退回。', 'insufficient'],
    ['甲团队二季度保证金已退回，云测服务费已冲销。', 'insufficient'],
  ] as const) {
    const result = await verify(bill + other, { previous });
    assert.equal(result.explore!.comparison!.direction, expected, other);
  }
  const total = await verify(current + '甲团队二季度保证金已退回。', { previous: await verify(initial) });
  assert.equal(total.explore!.comparison!.direction, 'insufficient');
});

test('per-unit questions and compound model conditions survive a matching customer name and bill', async () => {
  for (const field of ['人均', '每席位', '单价']) {
    const result = await verify('甲团队' + field + '一季度实际付款80元。', {
      question: '甲团队' + field + '季度实际付款有没有增加？',
      reply: { signal: { ...signal, basis: field + '实付' } },
    });
    assert.equal(result.explore!.brief!.signal.basis, field + '实付');
  }
  for (const supports of ['实付环比提高且成本下降', '实际付款环比增幅超过约定门槛', '实付笔数环比增加']) {
    const result = await verify(initial, { reply: { signal: { ...signal, supports } } });
    assert.equal(result.explore!.brief!.signal.supports, supports);
  }
});

test('next quarter is relative, while a dated quarter must match year and quarter', async () => {
  const previous = await verify(initial.replace('一季度', '2025年第一季度'));
  const text = current.replace('二季度', '2025年第二季度');
  for (const [period, expected] of [
    ['下一季度', 'supports'],
    ['下一季度结束时', 'supports'],
    ['下一季度结算时', 'supports'],
    ['2025 年第 2 季度', 'supports'],
    ['2026 年第 2 季度', 'insufficient'],
    ['2025 年第 1 季度', 'insufficient'],
    ['下一季度同比', 'insufficient'],
  ] as const) {
    const result = await verify(text, { previous, priorSignal: { ...signal, period } });
    assert.equal(result.explore!.comparison!.direction, expected, period);
  }
});

test('relative references to the same quarter are not assigned to Q1 when comparing Q2 and Q3', async () => {
  const previous = await verify(current);
  const third = current.replace('二季度', '三季度').replace('100', '120');
  for (const [extra, expected] of [
    ['甲团队同一季度没有实际付款。', 'insufficient'],
    ['甲团队上一季度没有实际付款。', 'insufficient'],
    ['甲团队一季度没有实际付款。', 'supports'],
  ] as const) {
    const result = await verify(third + extra, { previous });
    assert.equal(result.explore!.comparison!.direction, expected, extra);
  }
});

test('a count, threshold, additional condition or different charge cannot become a plain amount test', async () => {
  for (const [metric, basis] of [
    ['实际付款是否增加超过五十元', '实付增额门槛'],
    ['实际付款是否至少增加一成', '季度实付增幅门槛'],
    ['实际付款笔数有没有增加', '季度实付笔数'],
    ['实际付款是否增加且对应费用下降', '实付和对应费用'],
    ['云存储费实际付款有没有增加', '云存储费实付'],
    ['实际付款后的毛利有没有增加', '付款后的毛利'],
    ['扣除退款后的实际付款有没有增加', '净实付'],
  ] as const) {
    const specific = { ...signal, basis, supports: '达到约定标准', weakens: '未达到约定标准' };
    const previous = await verify(initial, {
      question: question.replace('实际付款有没有增加', metric),
      reply: { signal: specific },
    });
    assert.deepEqual(previous.explore!.brief!.signal, specific, metric);
    const result = await verify(current.replace('100', '81'), { previous });
    assert.equal(result.explore!.comparison!.direction, 'insufficient', metric);
  }
});

test('an investigate draft cannot move a payment to the other party or choose the opposite direction', async () => {
  const transfer = { ...signal, subject: '乙团队向甲团队的实付', basis: '乙团队付款回单' };
  const initial = '甲团队一季度实付80元。';
  const other = await verify(initial, {
    question: '乙团队向甲团队的季度实际付款有没有增加？',
    reply: { decision: 'investigate', signal: transfer },
  });
  assert.deepEqual(other.explore!.brief!.signal, transfer);
  const down = await verify(initial, {
    question: '甲团队的季度实际付款有没有减少？',
    reply: { decision: 'investigate', claim: '我预计下一季度仍会续约。' },
  });
  assert.match(down.explore!.brief!.signal.supports, /减少/);
});

test('equivalent seating terms and grouped prices can be confirmed without relaxing scope or period checks', async () => {
  const previous = await verify(initial.replace('80', '8,000.00'));
  for (const [text, direction] of [
    [current.replace('100', '10,000').replace('席位不变', '席位数不变'), 'supports'],
    [current.replace('100', '8,000').replace('本合同席位不变', '同一合同席位固定'), 'flat'],
    [current.replace('100', '6,500').replace('实际付款', '已实际支付金额'), 'weakens'],
    [current.replace('100', '8,100').replace('二季度', '第二季度的'), 'supports'],
    [current.replace('二季度', '2026年第二季度'), 'insufficient'],
    [current.replace('二季度', '三季度'), 'insufficient'],
    [current.replace('席位不变', ''), 'insufficient'],
    [current.replace('本合同', '合同乙'), 'insufficient'],
    [current.replace('100', '1,00'), 'insufficient'],
  ] as const) {
    const job = await verify(text, { previous });
    assert.equal(job.explore!.comparison!.direction, direction, text);
  }
  const first = await verify(initial);
  const repeated = await verify(current + current.replace('100', '100.00'), { previous: first, second: 'pro' });
  assert.equal(repeated.explore!.comparison!.direction, 'supports');
});
