export const kinds = { preference: '偏好', judgment: '判断', hypothesis: '假设', fact: '事实', todo: '待办' };
export const outcomes = { supported: '支持', weakened: '削弱', uncertain: '不确定' };
export const domains = {
  research: '通用研究', ethereum: '链上研究', 'us-equity': '美股研究',
  observation: '观察研究', discovery: '应用发现',
};

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export const memoryTime = at => dateFormat.format(new Date(at));

export function isBlocked(state, source) {
  return !!source?.id && state.blocked.some(entry => entry.domain === source.domain && entry.id === source.id);
}

export function filterMemories(state, { query = '', kind, status = 'active' }) {
  const search = query.trim().toLowerCase();
  return state.items.filter(item => {
    if (kind && item.kind !== kind) return false;
    if (search) {
      const s = item.source;
      const fields = [item.text, ...item.tags, s ? domains[s.domain] : '手动添加', s?.label, s?.id, s?.runId];
      if (!fields.some(value => value?.toLowerCase().includes(search))) return false;
    }
    switch (status) {
      case 'pinned': return item.status === 'active' && item.pinned;
      case 'conflict': return item.status === 'pending' && item.conflicts.length > 0;
      case 'expired': return item.status !== 'superseded' && item.expired;
      case 'blocked': return isBlocked(state, item.source);
      default: return item.status === status;
    }
  }).sort((a, b) => b.pinned - a.pinned || b.updatedAt.localeCompare(a.updatedAt));
}

export function saveCommand(fields, item) {
  const text = fields.text.trim();
  if (!text || text.length > 500) throw Error('请填写 1 到 500 字的记忆内容。');
  const tags = [...new Set(fields.tags.split(/[,，、\n]/).map(t => t.trim()).filter(Boolean))];
  if (tags.length > 8 || tags.some(tag => tag.length > 32)) throw Error('最多 8 个标签，每个不超过 32 字。');
  return {
    ...(item ? { action: 'edit', id: item.id, revision: item.revision } : { action: 'create' }),
    kind: fields.kind, text, tags, expiresAt: fields.expiresAt || null,
  };
}

// Edges are backed by individual records, never inferred transitively.
export function tagLinks(state) {
  const graph = new Map();
  for (const item of state.items) {
    if (item.status !== 'active' || item.expired || isBlocked(state, item.source)) continue;
    const tags = new Set(item.tags);
    for (const tag of tags) {
      if (!graph.has(tag)) graph.set(tag, { items: [], related: new Map() });
      const { items, related } = graph.get(tag);
      items.push(item);
      for (const other of tags) {
        if (other === tag) continue;
        if (!related.has(other)) related.set(other, []);
        related.get(other).push(item);
      }
    }
  }
  return graph;
}

export function timeline(items) {
  return items.flatMap(item => {
    const events = [{ type: 'created', at: item.createdAt, item }];
    for (const review of item.reviews) events.push({ type: 'review', at: review.at, item, review });
    if (!events.some(e => e.at === item.updatedAt)) events.push({ type: 'updated', at: item.updatedAt, item });
    return events;
  }).sort((a, b) => b.at.localeCompare(a.at));
}

export function reviewCounts(items) {
  const counts = { supported: 0, weakened: 0, uncertain: 0 };
  for (const item of items) for (const review of item.reviews) counts[review.outcome]++;
  return counts;
}

export function savedAsPending(command, before, after) {
  if (command.action === 'edit') return after.items.some(i => i.id === command.id && i.status === 'pending');
  if (command.action !== 'create') return false;
  const known = new Set(before.items.map(i => i.id));
  return after.items.some(i => !known.has(i.id) && i.status === 'pending'
    && i.kind === command.kind && i.text === command.text);
}
