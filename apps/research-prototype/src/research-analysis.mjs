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
// The UI and all export formats use the same evidence order. A whole-answer
// citation never supplies a missing claim link, even if every fragment was read.
export function researchCitations(run) {
  const { progress, assessment } = run.task;
  const sources = new Map(run.sources.map((s) => [s.id, s]));
  const requested = new Set(run.citedEvidenceIds);
  const byId = new Map();
  const names = new Map();
  for (const evidence of run.evidence) {
    if (!requested.has(evidence.id) || byId.has(evidence.id)) continue;
    const source = sources.get(evidence.sourceId);
    if (!source || (evidence.sourceHash && source.hash !== evidence.sourceHash)) continue;
    const inputs = evidence.calculation?.inputs;
    const origins = inputs ? inputs.map(({ id, hash }) => {
      const input = sources.get(id);
      return input?.hash === hash ? input : undefined;
    }) : [source];
    if (origins[0] !== source || origins.some((s) => !s)) continue;
    for (const origin of origins) {
      if (!names.has(origin.title)) names.set(origin.title, new Set());
      names.get(origin.title).add(origin.id);
    }
    byId.set(evidence.id, {
      number: byId.size + 1,
      evidence,
      source,
      origins,
      // A multi-input analysis is one citation, not independent evidence from each input.
      sourceKey: JSON.stringify(origins.map((s) => s.id).sort()),
      uses: 0,
    });
  }
  const cited = [...byId.values()];
  for (const ref of cited) {
    ref.title = ref.origins.map(({ title, id }) => {
      const ids = names.get(title);
      return ids.size > 1 ? `${title}（同名第 ${[...ids].indexOf(id) + 1} 份）` : title;
    }).join('、');
  }
  const claims = (run.claims ?? []).map(({ text, evidenceIds }) => {
    const refs = [...new Set(evidenceIds)].map((id) => byId.get(id)).filter(Boolean);
    for (const ref of refs) ref.uses++;
    return { text, refs };
  });
  const linked = claims.filter((claim) => claim.refs.length > 0).length;
  const labels = [];
  if (progress) {
    labels.push(progress.total ? `已读 ${progress.read}/${progress.total} 个原文片段` : '暂无原文片段');
    if (progress.computed) labels.push(`${progress.computed} 项分析结果`);
  }
  if (!cited.length) labels.push('无有效引用');
  else if (!linked) labels.push('整篇引用');
  else {
    const scope = linked === claims.length ? '逐条引用' : '部分引用';
    labels.push(`${scope}（${linked}/${claims.length} 条结论）`);
  }
  if (assessment?.sufficient === false && cited.length) labels.push('依据待补充');
  if (assessment?.checks?.length) labels.push('字段核对 · ' + assessment.checks.join('、'));
  const note = !cited.length ? '' : linked
    ? '编号标明引用位置，结论仍需核对。'
    : '引用仅对应整篇回答，未逐条关联结论。';
  return { cited, claims, linked, labels, note };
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
