import assert from 'node:assert/strict';
import test from 'node:test';
import { premiseIssue } from '../src/observation-grounding.js';
import { changedPaymentTarget, normalizeInvoiceClaim } from '../src/observation-parties.js';

const renewal = '海桥物流本月已按原价续费并实际支付排班工具服务费，席位和单价不变。';
const prepay = '松湖教育作为经销商，本季已向云杉科技实际支付口语评测工具的渠道预购款，云杉科技确认到账。';
const invoice = '青湾学校是该批口语评测账号的实际使用方，松湖教育已向青湾学校开票，青湾学校截至季末仍未向松湖教育付款。';

test('a renewal keeps the payer and the full project when the product name moves before the payment verb', () => {
  for (const line of [
    '海桥物流本月原价续费排班工具并实付服务费，席位和单价未变。',
    '该客户已按原价续费并实付排班工具服务费，可作为付费留存凭据，但未显示扩容或提价。',
    '海桥物流已按原价续费并实际支付排班工具服务费，到账且无退款，可支持付费留存。',
  ]) assert.equal(premiseIssue(line, [renewal]), undefined, line);
  for (const line of [
    '北岸物流本月原价续费排班工具并实付服务费。',
    '海桥物流上月原价续费排班工具并实付服务费。',
    '海桥物流本月原价续费报销工具并实付服务费。',
    '海桥物流本月已支付设备押金。',
  ]) assert.ok(premiseIssue(line, [renewal]), line);
});

test('a project renewal payment requires both the matching service fee and renewal evidence', () => {
  const paid = '原句显示海桥物流已按原价实付排班工具续费，且该笔服务费未退款。';
  const cited = [renewal, '续费服务费已到账且截至月末无退款。'];
  assert.equal(premiseIssue(paid, cited), undefined);
  assert.ok(premiseIssue(paid.replace('排班工具', '报销工具'), cited));
  assert.ok(premiseIssue(paid.replace('海桥物流', '北岸物流'), cited));
  assert.ok(premiseIssue(paid, [renewal.replace('续费并', '')]));
  assert.ok(premiseIssue(paid, [renewal.replace('排班工具服务费', '排班工具安装费')]));
  const referred = '该客户已就排班工具按原价实际付款续费，可作为本期付费留存凭据。';
  assert.equal(premiseIssue(referred, cited), undefined);
  assert.ok(premiseIssue(referred.replace('排班工具', '报销工具'), cited));
  assert.ok(premiseIssue(referred.replace('该客户', '北岸物流'), cited));
  assert.ok(premiseIssue(referred, [renewal.replace('原价', '折扣价')]));
  assert.ok(premiseIssue(referred, [renewal.replace('续费并', '')]));
});

test('receipt attributions identify the team and allow the cited quarter as the current period only', () => {
  const receipt = '青桥团队本合同席位不变，2026年第一季度实际付款1860元。';
  for (const line of [
    '该回执显示青桥团队本期在合同席位不变下发生实际付款。',
    '该回执确认青桥团队在当期、同一合同席位口径下已实际付款，但未载明结算项目。',
    '该回执记载青桥团队在同一合同和席位不变下发生季度实付，可作为优先核查凭据。',
    '该原句载明青桥团队在合同席位不变下发生本期实际付款，可作为核查季度实付变化的直接凭据。',
    '说明该团队在本合同席位下本期有实际付款记录。',
    '我预计本地核算会显示青桥团队本合同季度实付环比增加。',
  ]) {
    assert.equal(premiseIssue(line, [receipt]), undefined, line);
    assert.ok(premiseIssue(line.replace(/青桥团队|该团队/, '北岸团队'), [receipt]), line);
  }
  for (const when of ['上期', '下期', '第二季度', '2025年第一季度', '上月']) {
    const line = '该回执显示青桥团队' + when + '在合同席位不变下发生实际付款。';
    assert.ok(premiseIssue(line, [receipt]), line);
  }
  assert.ok(premiseIssue('该回执显示青桥团队本期实际付款。', ['青桥团队上期实际付款1860元。']));
});

test('a reseller and a school stay bound to their respective sides of the payment and invoice', () => {
  const cited = [prepay, invoice];
  for (const line of [
    '云杉科技本季已确认收到松湖教育支付的试点预购款。',
    '松湖教育本季已向云杉科技实际支付渠道预购款，云杉科技已确认到账。',
    '原句表明青湾学校被开票后截至季末仍未向松湖教育付款。',
    '青湾学校作为实际使用方，截至季末仍未向松湖教育付款。',
    '实际使用学校在季末对松湖教育的已开票款项仍未实付。',
    '本季有松湖教育实付，先查其后续；未承诺续购且学校未付，削弱长期付费。',
  ]) assert.equal(premiseIssue(line, cited), undefined, line);
  for (const line of [
    '松湖教育本季已确认收到云杉科技支付的试点预购款。',
    '青湾学校本季已向云杉科技实际支付渠道预购款。',
    '服务商已收到青湾学校的渠道预购实付款。',
    '学校已付款。',
    '松湖教育仍未向青湾学校付款。',
    '白鹭学校作为实际使用方，截至季末仍未向松湖教育付款。',
    '实际使用学校在季末对云杉科技的已开票款项仍未实付。',
    '本季有云杉科技实付。',
  ]) assert.ok(premiseIssue(line, cited), line);
  assert.ok(premiseIssue('学校未付款。', [invoice, '另一所白鹭学校本季已付款。']));
  assert.ok(premiseIssue('松湖教育已向云杉科技实际付款。', [
    '松湖教育作为经销商，别家教育已向云杉科技实际付款。',
  ]));
});

test('a receipt keeps the quoted reseller on the payer side, including the source named after 来自', () => {
  for (const line of [
    '本季服务商已确认收到经销商支付的渠道预购款。',
    '云杉科技本季收到的实付款来自渠道经销商松湖教育。',
    '本季云杉科技实收仅为松湖教育的一次性试点款。',
    '松湖教育作为经销商，本季已向云杉科技实际支付渠道预购款，说明本季实际收款来自经销商。',
  ]) assert.equal(premiseIssue(line, [prepay]), undefined, line);
  for (const line of [
    '本季经销商已确认收到服务商支付的渠道预购款。',
    '云杉科技本季收到的实付款来自渠道经销商青湾学校。',
    '本季云杉科技实收仅为青湾学校的一次性试点款。',
    '说明本季实际收款来自青湾学校。',
    '本季服务商已确认收到经销商支付的运维费。',
  ]) assert.ok(premiseIssue(line, [prepay, invoice]), line);
  const received = '本季服务商已确认收到经销商支付的渠道预购款。';
  assert.ok(premiseIssue(received, [prepay.replace('作为经销商，', '')]));
  assert.ok(premiseIssue(received, [prepay, prepay.replace('松湖教育', '林海教育')]));
});

test('a school receiving an invoice does not mean the school or the issuer has received payment', () => {
  for (const line of [
    '青湾学校虽为实际使用方，但松湖教育已开票而学校未付款，终端使用尚未转化为学校实付。',
    '青湾学校作为实际使用方，截至季末仍未向松湖教育付款，说明学校没有直接支付。',
    '学校未付款且无续购承诺，不足以判定长期付费，需待学校付款或续订原件。',
  ]) assert.equal(premiseIssue(line, [invoice]), undefined, line);
  for (const line of [
    '松湖教育已开票而学校已付款。',
    '松湖教育已开票而白鹭学校未付款。',
    '终端使用已转化为学校实付。',
    '学校仍未向云杉科技付款。',
    '需待学校付款或续订原件，但学校已经付款。',
  ]) assert.ok(premiseIssue(line, [invoice]), line);
  assert.ok(premiseIssue('青湾学校已收款。', ['青湾学校已收到发票。']));
});

test('an unnamed reseller can be replaced by the one documented issuer of this unpaid invoice only', () => {
  const claim = '学校作为使用方虽已收到开票，但季末仍未向经销商付款，削弱学校付费判断。';
  const supported = normalizeInvoiceClaim(claim, [invoice]);
  assert.ok(supported.includes('青湾学校') && supported.includes('松湖教育'));
  assert.ok(!supported.includes('经销商') && supported.includes('削弱学校付费判断'));
  assert.equal(premiseIssue(supported, [invoice]), undefined);
  for (const cited of [
    [invoice.replace('学校是', '学校是否为')],
    [invoice.replace('已向青湾学校开票', '未向青湾学校开票')],
    [invoice.replace('已向青湾学校开票', '已向别家学校开票')],
    [invoice.replace('仍未向松湖教育', '仍未向云杉科技')],
    [invoice.replace('仍未向松湖教育', '已向松湖教育')],
    [invoice, invoice.replaceAll('青湾学校', '白鹭学校')],
  ]) {
    assert.equal(normalizeInvoiceClaim(claim, cited), claim);
    assert.ok(premiseIssue(claim, cited));
  }
  for (const wrong of [claim.replace('未向', '已向'), claim.replace('经销商', '云杉科技'), claim.replace('学校作为', '白鹭学校作为')]) {
    assert.equal(normalizeInvoiceClaim(wrong, [invoice]), wrong);
    assert.ok(premiseIssue(wrong, [invoice]), wrong);
  }
});

test('a renewal forecast can cover the two documented buyers without turning the supplier into a buyer', () => {
  const cited = [prepay, invoice];
  const forecast = '我预计该口语评测工具在下季不会产生学校或松湖教育的续购实付，当前仅为本季试点预购。';
  assert.equal(premiseIssue(forecast, cited), undefined);
  assert.equal(premiseIssue('学校可能按预算周期延后付款并在下季续费。', cited), undefined);
  assert.equal(premiseIssue('学校可能先由经销商垫付试点费，待验证效果后再向经销商付款并续购。', cited), undefined);
  assert.ok(premiseIssue(forecast, [prepay]));
  assert.ok(premiseIssue(forecast, [invoice]));
  assert.ok(premiseIssue(forecast, [...cited, invoice.replaceAll('青湾学校', '其他学校')]));
  for (const line of [
    forecast.replace('松湖教育', '云杉科技'),
    forecast.replace('口语评测工具', '文档校对工具'),
    forecast.replace('学校', '白鹭学校'),
    '白鹭学校可能按预算周期延后付款并在下季续费。',
    '学校可能先由经销商垫付试点费，待验证效果后再向林江教育付款并续购。',
  ]) assert.ok(premiseIssue(line, cited), line);
});

test('a school payment check must match the unique unpaid invoice, even with a separate channel prepayment', () => {
  const cited = [prepay, invoice];
  const check = '青湾学校向松湖教育付款';
  for (const claim of [
    '我怀疑学校尚未直接付费，本季云杉科技实收仅为松湖教育的一次性试点款。',
    '我预计本季该口语评测工具在云杉科技的到账来自松湖教育的渠道试点预购款，青湾学校未直接付费。',
  ]) {
    assert.equal(changedPaymentTarget(claim, [check, '青湾学校仍无付款', '青湾学校已付款或松湖教育续购'], cited), false);
    assert.equal(changedPaymentTarget(claim, [check], [prepay]), true);
    assert.equal(changedPaymentTarget(claim, [check], [...cited, invoice.replaceAll('青湾学校', '白鹭学校')]), true);
    assert.equal(changedPaymentTarget(claim, [check], [prepay, invoice.replace('仍未向', '已向')]), true);
    for (const shifted of [
      '白鹭学校向松湖教育付款', '青湾学校向云杉科技付款', '松湖教育向青湾学校付款',
    ]) assert.equal(changedPaymentTarget(claim, [shifted], cited), true, shifted);
  }
});

test('a paired shorthand for reseller payment and end user arrears requires both sides and unique names', () => {
  const cited = [prepay, invoice, '该款只覆盖本季试点，松湖教育未承诺续购。'];
  const why = '松湖实付已确认，优先查该笔钱；青湾未付款且松湖无续购承诺，长期付费路径暂缓。';
  assert.equal(premiseIssue(why, cited), undefined);
  for (const line of [
    '松湖实付已确认。', '青湾未付款。', why.replace('青湾', '林泉'), why.replace('松湖', '云杉'),
    why.replace('青湾未付款', '青湾已付款'), why.replace('未付款', '未向云杉科技付款'),
  ]) assert.ok(premiseIssue(line, cited), line);
  assert.ok(premiseIssue(why, [...cited, '松湖科技已付款。']));
  assert.ok(premiseIssue(why, [...cited, '松湖集团本季尚未续购。']));
  assert.ok(premiseIssue(why, [prepay, invoice]));
  assert.ok(premiseIssue(why, [prepay, invoice.replace('口语评测', '其他业务'), cited[2]!]));
  assert.ok(premiseIssue(why, [...cited, '青湾集团本月未支付安装费。']));
  assert.ok(premiseIssue(why, [prepay, invoice.replace('仍未向', '已向')]));
  assert.ok(premiseIssue(why, [invoice, prepay.replace('确认到账', '尚未到账')]));
});

test('a possible future direct renewal preserves the actual channel payer and the supplier', () => {
  const cited = [prepay, invoice, '该款只覆盖本季试点，松湖教育未承诺续购。'];
  const claim = '我预计本季口语评测服务商确认到账的是松湖教育的试点渠道预付款，青湾学校近期不会直接向服务商续费付款。';
  assert.equal(premiseIssue(claim, cited), undefined);
  assert.equal(premiseIssue('可能是学校付款流程延迟或尚未验收，并不表示缺少长期付费意愿。', cited), undefined);
  const checks = ['青湾学校对云杉科技的口语评测续费实付', '青湾学校本季及下一续费期均无向云杉科技的续费到账'];
  assert.equal(changedPaymentTarget(claim, checks, cited), false);
  assert.equal(changedPaymentTarget(claim, [checks[0]!.replace('云杉科技', '松湖教育')], cited), true);
  assert.equal(changedPaymentTarget(claim, [checks[0]!.replace('口语评测', '口语')], cited), true);
  assert.ok(premiseIssue(claim, [prepay.replace('本季', '上季'), invoice, cited[2]!]));
  for (const wrong of [
    claim.replace('青湾学校', '白鹭学校'), claim.replace('松湖教育', '青湾学校'),
    claim.replace('近期不会', '已经'), claim.replace('口语评测', '平板租赁'),
  ]) assert.ok(premiseIssue(wrong, cited), wrong);
});

test('a reported conflict or a caveat about payment is not itself the name of a payer', () => {
  const bill = '远帆团队本合同席位不变，2026年第二季度实际付款1620元。';
  const denial = '远帆团队本合同仅有一笔扣款申请，银行拒绝执行，商户最终入账为零，季内未再发起扣款。';
  for (const line of [
    '银行对账记录显示该团队当季扣款申请被拒、商户未入账且季内无后续扣款，与采购系统所称实际付款相矛盾。',
    '银行对账显示该合同扣款被拒、商户未入账，直接威胁该付费路径的持续收费。',
    '银行对账显示扣款申请被拒绝、商户入账为零，削弱存在实际付款增加。',
    '该银行对账称扣款未执行且入账为零，削弱本季实付凭据。',
  ]) assert.equal(premiseIssue(line, [denial]), undefined, line);
  for (const line of [
    '采购系统导出仅称席位未变且存在实际付款，未提供可与银行流水对应的结算凭据。',
    '采购系统导出称席位不变且存在实际付款，与银行对账的未入账状态冲突。',
    '结算清单记载远帆团队在合同席位不变下形成本季实际付款，可作为待核实付费凭据。',
    '我预计采购系统所记的远帆团队当季实付最终有效入账。',
  ]) assert.equal(premiseIssue(line, [bill]), undefined, line);
  assert.ok(premiseIssue('结算清单记载北岸团队本季实际付款。', [bill]));
  assert.ok(premiseIssue('不能证明学校已付款，但青湾学校已付款。', [invoice]));
});

test('a payment count and a zero merchant receipt keep the period and direction of the bank conflict', () => {
  const bill = '远帆团队本合同席位不变，2026年第二季度实际付款1620元。';
  const bank = '远帆团队本合同在2026年第二季度仅有这一笔扣款申请，银行拒绝执行，商户最终入账为零，季内未再发起扣款。';
  const exported = '采购系统导出显示2026年第二季度有一笔实际付款记录，可能与上季度比较存在增加，但需与银行记录核对。';
  const denied = '银行对账显示第二季度唯一扣款申请被拒绝执行，商户最终未收到款项且季内无其他扣款，提示可能无实际付款。';
  assert.equal(premiseIssue(exported, [bill]), undefined);
  assert.equal(premiseIssue(denied, [bank]), undefined);
  assert.ok(premiseIssue(exported.replace('第二季度', '第一季度'), [bill]));
  assert.ok(premiseIssue(exported.replace('有一笔', '北辰团队有一笔'), [bill]));
  assert.ok(premiseIssue(denied.replace('未收到', '已收到'), [bank]));
  assert.ok(premiseIssue(denied.replace('商户', '北岸科技'), [bank]));
});
