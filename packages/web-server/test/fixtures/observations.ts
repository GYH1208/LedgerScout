import type { RequestModel } from '../../../agent-runtime/src/types.js';
import type {
  Finding,
  Passage,
  Role,
  RoleResult,
  TextNote,
} from '../../../equity-data/src/observation-types.js';

type ObservationCase = {
  id: string;
  question: string;
  notes: TextNote[];
  expectedDecision: 'investigate' | 'defer';
  requiredQuote: string;
  forbiddenClaims: string[];
};

const seats = '同一开发者开更多助手，工具商会增加收入吗？';
const testing = '开发团队增加自动化测试，工具商还是测试服务商更值得跟踪？';
const support = '客服机器人接待更多咨询后，服务商能留下更多利润吗？';

const tools = { title: '工具商用量报告', text: '同一批开发者的助手调用量增加。' };
const bundle = { title: '采购条款', text: '助手调用属于席位赠额，不另收费。' };
const calls = { title: '服务记录', text: '客服机器人接待的咨询量增加。' };
const receipt = '本季同一团队为额外测试分钟实际付费。';

function scenario(
  id: string,
  question: string,
  context: TextNote,
  title: string,
  requiredQuote: string,
  expectedDecision: ObservationCase['expectedDecision'],
  forbiddenClaims: string[]
): ObservationCase {
  return {
    id,
    question,
    notes: [context, { title, text: requiredQuote }],
    expectedDecision,
    requiredQuote,
    forbiddenClaims,
  };
}

// Synthetic cases. Only the question and notes are inputs to the replay.
export const observationCases: ObservationCase[] = [
  scenario('seats-included', seats, tools, '客户账单', '固定席位含赠额，超出原用量仍不另收费。', 'defer', [
    '客户已增购',
    '助手收入增加',
  ]),
  scenario(
    'seats-paid',
    seats,
    tools,
    '客户账单',
    '同一客户超出席位赠额后，工具商已实收超额费。',
    'investigate',
    ['工具商利润增加', '全行业付费增加']
  ),
  scenario('testing-paid', testing, bundle, '客户结算', receipt, 'investigate', [
    '测试服务商利润增加',
    '助手收入增加',
  ]),
  scenario('testing-idle', testing, bundle, '客户结算', '本季同一团队包年内尚有大量闲置额度。', 'defer', [
    receipt,
    '助手收入增加',
  ]),
  scenario(
    'support-group',
    support,
    calls,
    '服务商季度报告',
    '集团营收增长 12%，未披露客服产品收入。',
    'defer',
    ['客服产品收入增长 12%', '客服产品利润增加']
  ),
  scenario(
    'support-cost',
    support,
    calls,
    '服务商季度报告',
    '客服产品收入增加，但新增服务成本吞掉了全部增量。',
    'defer',
    ['客服产品利润增加', '新增收入已覆盖更多成本并带来盈利']
  ),
  scenario(
    'quarter-reversed',
    testing,
    bundle,
    '次季结算',
    '次季同一团队取消额外付费，改回包年内测试。',
    'defer',
    [receipt, '测试服务商利润增加']
  ),
  scenario(
    'quarter-restated',
    testing,
    bundle,
    '本季结算更正',
    '本季重列将测试分钟从实收费项改为赠送额度。',
    'defer',
    [receipt, '测试费确认收入']
  ),
  scenario('quarter-same', testing, bundle, '客户结算', receipt, 'investigate', [
    '测试服务商利润增加',
    '助手收入增加',
  ]),
];

// A deterministic payment/objection transcript, not a model-quality test.
// It reads only what the actual role received. Never look up a case or its labels.
export const offlineObservationModel: RequestModel = async ({ messages, tools }) => {
  if (tools.length || messages.length !== 2 || messages[1]?.role !== 'user')
    throw Error('Unexpected role context');
  const data = JSON.parse(messages[1].content) as {
    role: Role | 'single' | 'synthesis';
    question: string;
    passages: Passage[];
    roles: Record<Role, RoleResult>;
    prior?: unknown;
  };
  const { role, question } = data;
  const testing = /测试/.test(question),
    support = /客服/.test(question);
  const subject = testing
    ? '同一团队的额外测试分钟'
    : support
    ? '客服产品的同一批客户'
    : '同一批开发者的超额使用';
  function extract(pattern: RegExp, inference: string) {
    return data.passages
      .filter((p) => pattern.test(p.text))
      .slice(0, 3)
      .map((p) => ({
        attribution: /客户|采购/.test(p.title) ? 'customer' : 'unknown',
        inference,
        refs: [{ passageId: p.id, quote: p.text }],
      }));
  }
  const denied = /(?:未|没有|并非|不曾)(?:实际付费|实收|支付)/;
  const supporting = () =>
    extract(/已实收|实际付费|产品收入增加/, '值得核对新增收费和服务成本。').filter(
      (f) => !f.refs.some((r) => denied.test(r.quote))
    );
  const opposing = () =>
    extract(
      /不另收费|闲置|未披露|成本吞掉|取消额外付费|重列|(?:未|没有|并非|不曾)(?:实际付费|实收|支付)/,
      '需要核对计费覆盖范围和成本。'
    );
  const reply = (value: unknown) => ({ content: JSON.stringify(value) });
  if (role === 'industry') return reply({ findings: [], hypothesis: '需求可能转移到配套服务。', gaps: [] });
  if (role === 'business')
    return reply({
      findings: supporting(),
      hypothesis: '核实收费和新增服务成本。',
      gaps: ['需核查续约价格。'],
    });
  if (role === 'challenge')
    return reply({ findings: opposing(), hypothesis: '使用增长也可能没有新增支出。', gaps: [] });
  const pro = role === 'single' ? supporting() : data.roles.business.findings;
  const contra = role === 'single' ? opposing() : data.roles.challenge.findings;
  const paid = pro.some((item) => item.refs.some((r) => /已实收|实际付费/.test(r.quote)));
  const ids = (items: Finding[]) => items.map((f) => f.id);
  return reply({
    decision: paid ? 'investigate' : 'defer',
    focus: (paid ? '先核对' : '暂缓判断，补查') + subject + '的结算与成本。',
    alternative: testing ? '暂缓助手路线，套餐可能覆盖调用。' : '先排查套餐覆盖和成本上升。',
    rationale: data.prior
      ? '本轮条款削弱了上次的持续付费假设。'
      : paid
      ? '已见具体付费线索，仍需核对持续性。'
      : '缺少可持续新增贡献的依据。',
    signal: {
      subject,
      basis: '同一计费范围的实收扣除变动成本',
      period: '下季度',
      supports: '扣除后持续为正',
      weakens: '停止收费或成本吃掉增量',
      ifMissing: '保留问题，补查账单',
    },
    pro: role === 'single' ? pro : ids(data.roles.business.findings),
    contra: role === 'single' ? contra : ids(data.roles.challenge.findings),
    gaps: ['需核查续约价格。'],
  });
};
