import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryStore, type Domain } from '../src/memory-store.js';
import { MemoryService } from '../src/memory-service.js';

// Each row lists the complete desired set, so extra context fails the case too.
const notes = {
  format: '先给结论，再列证据',
  company: '我关注英伟达的数据中心',
  metric: '我偏好用表格比较自由现金流',
  pinned: '台积电的资本开支需要复查',
};
const cases: [Domain, string, (keyof typeof notes)[]][] = [
  ['ethereum', '以太坊余额还有多少？', ['format']],
  ['observation', '门店客流有什么变化？', ['format']],
  ['research', '哪些城市适合徒步？', ['format']],
  ['research', '资本支出', ['format', 'pinned']],
  ['discovery', '数据中心', ['format', 'company']],
  ['research', 'FCF', ['format', 'metric']],
  ['us-equity', 'NVDA 营收', ['format', 'company']],
  ['us-equity', 'TSMC FCF', ['format', 'metric', 'pinned']],
  ['us-equity', 'AAPL 库存', ['format']],
  ['research', '这次不要用表格，比较自由现金流', ['format']],
  ['research', '这次请先列证据，再给结论', []],
  ['research', '比较自由现金流，表格里的口径有变化吗？', ['format', 'metric']],
];

for (const [domain, query, expected] of cases) {
  test(`memory shortlist · ${domain} · ${query}`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-relevance-'));
    const store = new MemoryStore(dir);
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    for (const text of [notes.format, notes.company, notes.metric]) {
      store.apply({ action: 'create', kind: 'preference', text });
    }
    store.apply({ action: 'create', kind: 'todo', text: notes.pinned });
    const { id, revision } = store.state().items[0]!;
    store.apply({ action: 'pin', id, revision, pinned: true });
    const service = new MemoryService(store, () => false, () => []);
    const actual = service.recall(query, { domain }).map(hit => hit.item.text);
    assert.deepEqual(actual.sort(), expected.map(key => notes[key]).sort());
  });
}
