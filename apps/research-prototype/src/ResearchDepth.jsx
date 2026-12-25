import './research-depth.css';

export const settings = {
  quick: { name: '快速查询', tools: 6, models: 8 },
  standard: { name: '标准研究', tools: 15, models: 20 },
  deep: { name: '深度研究', tools: 40, models: 50 },
};

const stages = {
  understand: '梳理问题',
  web: '核对网页',
  collect: '读取材料',
  table: '计算表格',
  compare: '对比来源',
  extract: '分析文档',
  corroborate: '交叉核验',
  challenge: '核对更正线索',
  verify: '校验引用',
  report: '生成报告',
};

export function ActivePlan({ progress }) {
  const plan = progress?.find((event) => event.type === 'research_plan')?.name;
  if (!plan) return null;
  return (
    <p className="muted research-stages">
      {plan
        .split(',')
        .map((stage) => stages[stage])
        .filter(Boolean)
        .join(' → ')}
    </p>
  );
}

export function ResearchDepth({ value, onChange, disabled }) {
  const { tools, models } = settings[value];
  return (
    <div className="research-depth">
      <label>
        研究深度
        <select
          aria-label="研究深度"
          value={value}
          disabled={disabled}
          aria-describedby="depth-budget"
          onChange={(event) => onChange(event.target.value)}
        >
          {Object.entries(settings).map(([key, mode]) => (
            <option value={key} key={key}>
              {mode.name}
            </option>
          ))}
        </select>
      </label>
      <span id="depth-budget">
        本轮上限为 {tools} 次工具调用、{models} 次模型请求，最长 5 分钟。
        {value === 'deep' && <strong>可能产生更多模型费用。</strong>}
      </span>
    </div>
  );
}

export function ResearchPlan({ task }) {
  const mode = settings[task.depth];
  if (!mode) return null;
  const progress = task.progress;
  return (
    <details className="research-plan">
      <summary>
        {mode.name}
        {progress && (
          <>
            {' '}
            · 已读 {progress.read}/{progress.total} 个片段
            {progress.computed > 0 && <> · {progress.computed} 次分析</>}
          </>
        )}
      </summary>
      <p>
        工具调用 {task.budget.tools}/{task.limits.maxToolCalls} · 模型请求 {task.budget.models}/
        {task.limits.maxModelRequests}
        {progress?.compactions > 0 && <> · 已压缩上下文 {progress.compactions} 次</>}
      </p>
      <ol>
        {task.steps.map((step) => (
          <li key={step.name}>
            {stages[step.name] ?? step.name}
            <span>
              {{ completed: '已完成', pending: '未完成', running: '进行中', skipped: '未执行' }[step.status]}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}
