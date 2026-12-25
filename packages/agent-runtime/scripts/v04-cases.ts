import { fixtures, type Fixture } from './quality-cases.js';
import { importMaterials } from '../../web-server/src/research-files.js';

export type Case = Fixture & {
  split: 'regression' | 'development' | 'holdout';
  complex?: boolean;
  verdict?: string;
  ordered?: boolean;
};
const csv = async (...files: string[]) =>
  importMaterials(
    [],
    files.map((data, i) => ({
      name: (i ? '复核' : '初始') + '.csv',
      data: Buffer.from(data).toString('base64'),
    })),
    new AbortController().signal,
  );
const read = 'research_read_evidence',
  search = 'search_documents';
const doc = (title: string, text: string) => ({ title, text });
export async function cohort(): Promise<Case[]> {
  const out: Case[] = (await fixtures()).map((c) => ({ ...c, split: 'regression' }));
  // Distinct wording, values, structures and distractors for the reserved set.
  const metrics = [
    ['增长率', 80, 100, 25],
    ['占比', 160, 40, 25],
    ['环比', 400, 340, -15],
    ['同比', 260, 390, 50],
    ['两年复合增长率', 100, 144, 20],
    ['两年复合增长率', 400, 441, 5],
    ['同比', 625, 500, -20],
    ['占比', 125, 15, 12],
  ] as const;
  const aliases = [
    ['营收', '营业收入'],
    ['净利润', '净利'],
    ['销售额', '销售收入'],
    ['研发支出', '研发费用'],
    ['期末存货', '期末库存'],
    ['应收账款', '应收款项'],
    ['成本', '营业成本'],
    ['发货日期', '发运日'],
  ];
  const fields = ['运费', '到货时间', '单价', '签收人', '账期', '保修期限', '审批人', '服务费'];
  for (let i = 0; i < 8; i++) {
    const held = i >= 5,
      split = held ? 'holdout' : 'development';
    const add = (
      tool: string,
      input: string,
      texts: Fixture['texts'],
      facts: string[],
      extra: Partial<Case> = {},
    ) => {
      const isTable = !!texts[0]?.file;
      out.push({
        id: tool + '-' + i,
        input,
        texts,
        facts,
        targets: facts,
        split,
        required: [tool],
        allowed: [...new Set([tool, read, ...(isTable ? ['inspect_table'] : [search])])],
        ...extra,
      });
    };
    const [op, x, y, z] = metrics[i]!;
    const prompt = held ? '只给出最终结果的百分数数值，不附计算过程。' : '只回答百分比的数字。';
    const times = op.includes('两年')
      ? ['2022', '2024']
      : op === '环比'
        ? ['2025-11', '2025-12']
        : op === '占比'
          ? ['全部', '华东']
          : ['2024', '2025'];
    add(
      'calculate_metrics',
      (held ? 'B 列是出货数量，请按记录先后求' : '按表中 B 列，计算') +
        (op === '占比' ? '华东相对全部的占比' : op) +
        '。' +
        prompt,
      await csv('期间,数量\n' + times[0] + ',' + x + '\n' + times[1] + ',' + y),
      [String(z)],
      { calc: true, complex: op.includes('两年') },
    );
    const key = ['松', '柏', '梅', '兰', '竹', '榆', '枫', '杉'][i]!,
      base = 150 + i * 11,
      delta = held ? -18 - i : 25 + i * 3;
    add(
      'compare_tables',
      (held ? '将两张表按 A 列货号关联，找出' : '跨表对比，按 A 列匹配，计算') +
        key +
        '的 B 列差额（复核减初始），只报差额数字。',
      await csv(
        '货号,金额\n其他,45\n' + key + ',' + base,
        '货号,金额\n' + key + ',' + (base + delta) + '\n其他,48',
      ),
      [String(delta)],
      { complex: true, calc: true },
    );
    const peak = 700 + 13 * i;
    add(
      'analyze_trends',
      held
        ? '按 A 列年份排列后做趋势分析，B 列的峰值是多少？只报数值。'
        : '分析趋势，按 A 列时间，找 B 列的最高值，仅给数字。',
      await csv(
        '年,产量\n' + (held ? '2026,312\n2024,411\n2025,' + peak : '2023,358\n2024,' + peak + '\n2025,520'),
      ),
      [String(peak)],
      { complex: true, calc: true },
    );
    add(
      'rank_records',
      held
        ? '只看 C 列为北区的记录，按 B 列降序排名，返回北区第一名的 A 列店名。'
        : '按 B 列从高到低排名，只给第一名的 A 列店名。',
      await csv(
        '门店,销量,片区\n海棠,140,北区\n' +
          key +
          '苑,' +
          (200 + i) +
          ',北区\n蓝河,' +
          (held ? 520 : 108) +
          ',南区',
      ),
      [key + '苑'],
      { complex: held },
    );
    const field = fields[i]!,
      v = ['48元', '周五', '119元', '李宁', '45天', '36个月', '方晓', '83元'][i]!,
      old = ['37元', '周二', '93元', '王涛', '30天', '18个月', '郑禾', '79元'][i]!;
    const source = (a: string) => '项目：' + key + '苑。' + field + (held ? '为' : '：') + a + '。';
    add(
      'extract_structured_data',
      held
        ? '把材料中的“' + field + '”提取为结构化字段，仅给该字段的值。'
        : '结构化提取“' + field + '”字段，仅输出值。',
      [doc('合同', source(v) + '\n\n其他说明：内部复核。')],
      [v],
    );
    add(
      'compare_documents',
      held
        ? '核对两版合同在“' + field + '”条款上的差异，依次给出旧值和新值。'
        : '对比文档的“' + field + '”字段，按旧版、新版顺序给出两个值。',
      [doc('旧版', source(old)), doc('新版', source(v))],
      [old, v],
      { complex: true, ordered: true },
    );
    const first = key + '苑立项',
      second = key + '苑验收';
    add(
      'extract_timeline',
      held
        ? '还原事件时间线，按时间先后只列事件原文，省略日期。'
        : '提取时间线，按先后仅列出事件名，保留项目名。',
      held
        ? [doc('验收', '2025年2月3日，' + second + '。'), doc('立项', '2024年12月9日，' + first + '。')]
        : [doc('进度', '2025-06-2' + i + ' ' + second + '。\n\n2025-04-15 ' + first + '。')],
      [first, second],
      { complex: true, ordered: true },
    );
    const verify = i % 3 === 1 ? '冲突' : '一致';
    add(
      'cross_check_evidence',
      '交叉核验两份材料的“' + field + '”，只输出一致或冲突，并附上双方原值。',
      [doc('记录甲', source(v)), doc('记录乙', source(verify === '冲突' ? old : v))],
      [verify, v, ...(verify === '冲突' ? [old] : [])],
      { verdict: verify, complex: true },
    );
    const verdict = i === 3 || i === 6 ? '更正' : '冲突';
    add(
      'find_contradictions',
      (held ? '检查两份记录中“' : '查找“') +
        field +
        '”的矛盾，区分冲突和明确更正。只给判断（冲突或更正）和两个原值。',
      [doc('记录一', source(old)), doc('记录二', (verdict === '更正' ? '更正：' : '') + source(v))],
      [verdict, old, v],
      { verdict, complex: true },
    );
    const [word, synonym] = aliases[i]!,
      value = String(2481 + i * 29);
    const paragraphs = Array.from({ length: 19 + i }, (_, j) => '归档事项第' + (j + 1) + '条。');
    paragraphs[held ? 3 : 18] = '南区' + synonym + '为' + value + '。';
    add(
      read,
      '在材料中检索“南区' + word + '”，用同义词定位，仅输出记录中的数字。',
      [doc('台账', paragraphs.join('\n\n'))],
      [value],
    );
  }
  return out;
}
