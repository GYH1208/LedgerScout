const labels = {
  query_table: '表格计算',
  inspect_table: '表格概况',
  compare_tables: '跨表对比',
  calculate_metrics: '指标计算',
  rank_records: '分组排名',
  analyze_trends: '趋势分析',
  extract_timeline: '事件时间线',
  extract_structured_data: '字段提取',
  compare_documents: '版本对比',
  cross_check_evidence: '交叉核验',
  find_contradictions: '矛盾核对',
};
export const operationLabel = (e) => labels[e.calculation?.name] ?? '分析结果';
export function assessmentLabels(task) {
  const a = task.assessment,
    p = task.progress;
  if (!a || !p) return [];
  return [
    a.resolved ? '问题已解决' : '问题待核对',
    a.sufficient ? '引用依据齐全' : '依据待补充',
    '原文 ' + p.read + '/' + p.total,
    ...a.checks,
  ];
}
export function citedSources(run, e) {
  const inputs = e.calculation?.inputs;
  if (!inputs) return run.sources.filter((s) => s.id === e.sourceId);
  return inputs.flatMap((ref) => run.sources.filter((s) => s.id === ref.id && s.hash === ref.hash));
}
export function analysisRows(e) {
  if (!e.calculation) return [];
  let page;
  try {
    page = JSON.parse(e.text);
  } catch {
    return [];
  }
  if (!Array.isArray(page.rows)) return [];
  return page.rows.map((r) => {
    const ref = [r.title, r.page ? '第 ' + r.page + ' 页' : r.paragraph ? '第 ' + r.paragraph + ' 段' : '']
      .filter(Boolean)
      .join(' · ');
    if (r.event) return [r.date, r.event, ref];
    if (r.field) return [r.field, r.value ?? '缺少原值', [ref, r.verdict].filter(Boolean).join(' · ')];
    if (r.metric)
      return [
        '计算结果',
        r.value + r.unit,
        '基期 ' + r.base + ' · 本期 ' + r.current + (r.periods ? ' · ' + r.periods + ' 期' : ''),
      ];
    if (r.key)
      return [r.key, r.value ?? '无法比较', '初始 ' + (r.left ?? '缺失') + ' · 复核 ' + (r.right ?? '缺失')];
    if (r.rank)
      return [
        [r.group, r.label].filter(Boolean).join(' · ') || '第 ' + r.row + ' 行',
        r.value,
        '第 ' + r.rank + ' 名 · 百分位 ' + r.percentile + '%',
      ];
    if (r.direction)
      return ['总体趋势', r.direction, '最高 ' + r.peak + ' · 最低 ' + r.low + ' · 变化 ' + r.delta];
    if (r.time)
      return [
        r.time,
        r.value,
        [r.turn === 'peak' ? '局部高点' : r.turn === 'trough' ? '局部低点' : '', r.anomaly ? '异常波动' : '']
          .filter(Boolean)
          .join(' · '),
      ];
    if (r.versions)
      return [
        '位置 ' + r.position,
        r.changed ? '有差异' : '相同',
        r.versions.map((v) => v?.text ?? '缺失').join(' / '),
      ];
    if (r.id) return [r.id, r.name ?? '未命名', '数值 ' + r.numeric + ' · 空缺 ' + r.missing];
    return [
      r.group ?? (r.row ? '第 ' + r.row + ' 行' : '计算值'),
      r.value ?? '缺失',
      r.rows ? '有效数值 ' + r.numeric + ' / ' + r.rows : '',
    ];
  });
}

const label = {
  user_text: '用户提供文本',
  pdf: 'PDF',
  txt: 'TXT',
  markdown: 'Markdown',
  docx: 'DOCX',
  csv: 'CSV',
  xlsx: 'XLSX',
};
export function sourceLabel(source) {
  return source?.pageSnapshot ? '网页正文' : source?.web ? '网页摘录' : label[source?.kind] ?? '研究材料';
}
