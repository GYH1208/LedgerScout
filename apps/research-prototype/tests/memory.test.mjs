import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import * as memory from '../src/memory-model.js';

let vite;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
});
after(() => vite.close());

const render = (component, props) => renderToStaticMarkup(createElement(component, props));

test('live research, chain, equity and observation each offer one closed memory dialog, demo offers none', async (t) => {
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.location = new URL('http://localhost/?mode=live');
  t.after(() => { delete globalThis.matchMedia; delete globalThis.location; });
  const { App } = await vite.ssrLoadModule('/src/App.jsx');
  const { LiveApp } = await vite.ssrLoadModule('/src/LiveApp.jsx');
  const { default: EquityApp } = await vite.ssrLoadModule('/src/EquityApp.jsx');
  const trigger = /<button[^>]*aria-haspopup="dialog"[^>]*>[^]*?研究记忆[^]*?<\/button>/g;
  assert.doesNotMatch(render(App), /研究记忆/);
  for (const domain of ['research', 'ethereum', 'us-equity', 'observation']) {
    location.searchParams.set('tab', domain === 'observation' ? 'discover' : 'research');
    const html = ['research', 'ethereum'].includes(domain) ? render(LiveApp, { initialKind: domain }) : render(EquityApp);
    assert.equal(html.match(trigger)?.length, 1, domain);
    assert.doesNotMatch(html, /<dialog|预览关联/);
  }
});

test('long preview text and scope stay in a POST body, and edits retain optimistic revisions and client headers', async (t) => {
  const api = await import('../src/live-api.js');
  const state = { enabled: true, autoCapture: true, blocked: [], items: [] };
  const responses = [state, { matches: [] }, { matches: [] }, { error: '记录已改变' }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const response = responses.shift();
    return Response.json(response, { status: response.error ? 409 : 200 });
  });
  const { signal } = new AbortController();
  assert.deepEqual(await api.getMemory(signal), state);
  const q = '中文'.repeat(2000);
  const preview = await api.recallMemory(q, { domain: 'observation', id: 'o_1', label: 'private' }, signal);
  assert.deepEqual(preview.matches, []);
  await api.recallMemory('', { domain: 'us-equity', id: null }, signal);
  const change = { action: 'edit', id: 't', text: '更新', revision: 14 };
  await assert.rejects(api.updateMemory(change), /记录已改变/);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), [
    '/api/memory', '/api/memory/recall', '/api/memory/recall', '/api/memory',
  ]);
  const recall = fetch.mock.calls[1].arguments[1];
  assert.equal(recall.signal, signal);
  assert.equal(recall.method, 'POST');
  assert.equal(recall.headers['x-ledgerscout-client'], 'web');
  assert.deepEqual(JSON.parse(recall.body), { q, domain: 'observation', id: 'o_1' });
  assert.deepEqual(JSON.parse(fetch.mock.calls[2].arguments[1].body), { q: '', domain: 'us-equity' });
  const post = fetch.mock.calls[3].arguments[1];
  assert.equal(post.method, 'POST');
  assert.equal(post.headers['x-ledgerscout-client'], 'web');
  assert.deepEqual(JSON.parse(post.body), change);
});

const item = {
  id: 'm1', revision: 2, createdAt: '2026-10-23T16:00:00.000Z', updatedAt: '2026-10-25T10:15:00.000Z',
  text: '观察续费意愿', kind: 'judgment', status: 'active', tags: ['订阅', 'XYZ'],
  pinned: false, expired: false, conflicts: [], reviews: [],
  source: { domain: 'observation', id: 's1', label: '运营观察', runId: 'run_123' },
};
const candidate = { ...item, id: 'm2', status: 'pending', conflicts: ['m1'], text: '关注退款而非续费' };
const state = { enabled: true, autoCapture: true, blocked: [], items: [item, candidate] };

test('library search combines source, type, tags and status, sorting pinned items before recent items', () => {
  const records = { ...state, items: [
    ...state.items,
    { ...item, id: 'm3', kind: 'todo', tags: ['合同'], expired: true },
    { ...item, id: 'm4', kind: 'fact', status: 'superseded' },
    { ...item, id: 'm5', kind: 'preference', pinned: true, tags: ['合同'] },
  ] };
  const ids = filters => memory.filterMemories(records, filters).map(i => i.id);
  assert.deepEqual(ids({}), ['m5', 'm1', 'm3']);
  assert.deepEqual(ids({ query: ' xyz ' }), ['m1']);
  assert.deepEqual(ids({ query: '运营', kind: 'todo' }), ['m3']);
  assert.deepEqual(ids({ query: 'xyz', kind: 'todo' }), []);
  assert.deepEqual(ids({ status: 'conflict' }), ['m2']);
  assert.deepEqual(ids({ status: 'expired' }), ['m3']);
  assert.deepEqual(ids({ status: 'superseded' }), ['m4']);
  assert.deepEqual(ids({ status: 'pending', query: '退款' }), ['m2']);
  assert.equal(records.items[0].id, 'm1');
});

test('editing trims and validates only editable fields, carries revision and explicitly clears expiration', () => {
  const data = { ...item, tags: '订阅， XYZ, 合同回款、订阅', text: ' 观察回款 ', expiresAt: '' };
  assert.deepEqual(memory.saveCommand(data, item), {
    action: 'edit', id: 'm1', revision: 2, kind: 'judgment', text: '观察回款',
    tags: ['订阅', 'XYZ', '合同回款'], expiresAt: null,
  });
  assert.deepEqual(memory.saveCommand({ ...data, tags: '', expiresAt: '2027-01-01' }), {
    action: 'create', kind: 'judgment', text: '观察回款', tags: [], expiresAt: '2027-01-01',
  });
  assert.throws(() => memory.saveCommand({ ...data, text: ' ' }), /内容/);
  assert.throws(() => memory.saveCommand({ ...data, text: '字'.repeat(501) }), /500/);
  assert.throws(() => memory.saveCommand({ ...data, tags: '1,2,3,4,5,6,7,8,9' }), /8/);
  assert.throws(() => memory.saveCommand({ ...data, tags: '长'.repeat(33) }), /32/);
});

test('co-occurrences trace to shared tags on eligible records only, matching disabled sources by both domain and id', () => {
  const blocked = { domain: 'research', id: 's1' };
  const records = { ...state, blocked: [blocked], items: [
    ...state.items,
    { ...item, id: 'm3', tags: ['订阅', '续约', '订阅'] },
    { ...item, id: 'm4', tags: ['续约', '回款'] },
    { ...item, id: 'm5', tags: ['订阅', '误报'], source: blocked },
    { ...item, id: 'm6', status: 'superseded', tags: ['订阅', '旧版'] },
    { ...item, id: 'm7', expired: true, tags: ['订阅', '到期'] },
  ] };
  const graph = memory.tagLinks(records);
  assert.deepEqual(graph.get('订阅').items.map(i => i.id), ['m1', 'm3']);
  assert.deepEqual([...graph.get('订阅').related.keys()], ['XYZ', '续约']);
  assert.deepEqual(graph.get('XYZ').related.get('订阅').map(i => i.id), ['m1']);
  assert.equal(graph.get('XYZ').related.has('续约'), false);
  assert.equal(memory.isBlocked(records, item.source), false);
  assert.equal(memory.isBlocked(records, blocked), true);
});

test('timeline shows actual timestamps and never doubles the most recent review as another edit', () => {
  const records = [{ ...item, reviews: [
    { at: '2026-10-24T05:00:00.000Z', outcome: 'uncertain', note: '等待续费' },
    { at: item.updatedAt, outcome: 'supported', note: '已续费' },
  ] }, { ...candidate, updatedAt: '2026-10-25T11:00:00.000Z' }];
  const events = memory.timeline(records);
  assert.deepEqual(events.map(e => [e.type, e.item.id]), [
    ['updated', 'm2'], ['review', 'm1'], ['review', 'm1'], ['created', 'm1'], ['created', 'm2'],
  ]);
  assert.equal(events[1].review.note, '已续费');
  assert.deepEqual(memory.reviewCounts(records), { supported: 1, weakened: 0, uncertain: 1 });
});

test('candidates expose old and proposed texts and only allow valid, explicit confirmation paths', async () => {
  const { MemoryRow } = await vite.ssrLoadModule('/src/MemoryList.jsx');
  assert.equal(typeof MemoryRow, 'function');
  const row = fields => render(MemoryRow, { item: { ...candidate, ...fields }, tools: { state } });
  const conflict = row({});
  assert.match(conflict, /关注退款而非续费/);
  assert.match(conflict, /观察续费意愿/);
  assert.match(conflict, /取代旧记忆/);
  assert.doesNotMatch(conflict, /确认记忆/);
  assert.doesNotMatch(row({ conflicts: ['m1', 'm4'] }), /确认记忆|取代旧记忆/);
  assert.match(row({ conflicts: [] }), /确认记忆/);
  assert.match(row({ conflicts: [] }), /拒绝/);
  assert.doesNotMatch(row({ expired: true }), /确认记忆|取代旧记忆/);
  assert.match(row({ expired: true }), /已过期/);
  assert.match(row({ expired: true }), /编辑/);
});

test('details retain source and replacement provenance, with superseded records read-only apart from deletion', async () => {
  const { MemoryDetails } = await vite.ssrLoadModule('/src/MemoryList.jsx');
  assert.equal(typeof MemoryDetails, 'function');
  const tools = { state: { ...state, items: [{ ...item, status: 'superseded' }, { ...candidate, status: 'active', replaces: 'm1' }] } };
  const previous = render(MemoryDetails, { item: tools.state.items[0], tools });
  assert.match(previous, /s1/);
  assert.match(previous, /run_123/);
  assert.match(previous, /关注退款而非续费/);
  assert.match(previous, /删除/);
  assert.doesNotMatch(previous, /置顶|编辑|记录复盘/);
  const current = render(MemoryDetails, { item: tools.state.items[1], tools });
  assert.match(current, /观察续费意愿/);
  assert.match(current, /停用此来源/);
  assert.match(current, /记录复盘/);
});

test('a blocked current session still has a settings control before it has any memories', async () => {
  const { MemorySettings } = await vite.ssrLoadModule('/src/MemoryViews.jsx');
  assert.equal(typeof MemorySettings, 'function');
  const context = { domain: 'ethereum', id: 'chain1', label: '链上会话' };
  const tools = { state: { ...state, items: [], blocked: [context], autoCapture: false } };
  const html = render(MemorySettings, { context, tools });
  assert.match(html, /链上会话/);
  const switches = html.match(/<button[^>]*role="switch"[^>]*>/g) ?? [];
  assert.equal(switches.length, 3);
  assert.match(switches.find(tag => tag.includes('使用研究记忆')), /aria-checked="true"/);
  assert.match(switches.find(tag => tag.includes('允许当前来源')), /aria-checked="false"/);
  assert.match(switches.find(tag => tag.includes('自动建议记忆')), /aria-checked="false"/);
  const home = render(MemorySettings, { context: { domain: 'research' }, tools });
  assert.doesNotMatch(home, /允许当前来源/);
  assert.match(home, /chain1/);
});

test('preview presents server reasons and provenance without claiming a model used them', async () => {
  const { RecallResults } = await vite.ssrLoadModule('/src/MemoryViews.jsx');
  assert.equal(typeof RecallResults, 'function');
  const html = render(RecallResults, { matches: [{ item, reasons: ['标签命中 XYZ', '近期更新'], score: 77 }] });
  assert.match(html, /标签命中 XYZ/);
  assert.match(html, /近期更新/);
  assert.match(html, /观察续费意愿/);
  assert.match(html, /运营观察/);
  assert.doesNotMatch(html, /77%|已发送/);
  assert.match(render(RecallResults, { matches: [] }), /没有匹配/);
});

test('judgment review statistics count each note once and present only eligible records for review', async () => {
  const { MemoryReviews } = await vite.ssrLoadModule('/src/MemoryViews.jsx');
  assert.equal(typeof MemoryReviews, 'function');
  const records = [{ ...item, reviews: [
    { at: item.createdAt, outcome: 'supported', note: '已续约' },
    { at: item.updatedAt, outcome: 'weakened', note: '又退款' },
  ] }, candidate, { ...item, id: 'm4', expired: true }];
  const html = render(MemoryReviews, { tools: { state: { ...state, items: records } } });
  assert.match(html, /支持 1/);
  assert.match(html, /削弱 1/);
  assert.match(html, /不确定 0/);
  assert.match(html, /又退款/);
  assert.equal(html.match(/记录复盘/g)?.length, 1);
});

test('memory form distinguishes editing from a new note and never preselects a review outcome', async () => {
  const { MemoryForm } = await vite.ssrLoadModule('/src/MemoryForm.jsx');
  assert.equal(typeof MemoryForm, 'function');
  const edit = render(MemoryForm, { mode: 'edit', item });
  assert.match(edit, /观察续费意愿/);
  assert.match(edit, /订阅，XYZ/);
  assert.match(edit, /maxlength="500"/i);
  const review = render(MemoryForm, { mode: 'review', item });
  assert.equal(review.match(/type="radio"/g)?.length, 3);
  assert.doesNotMatch(review, / checked/);
  assert.match(review, /maxlength="300"/i);
  const remove = render(MemoryForm, { mode: 'delete', item: candidate });
  assert.match(remove, /确认拒绝/);
  assert.match(remove, /关注退款而非续费/);
});

test('panel exposes the local-only loading state and leaves all data controls out until connected', async () => {
  const { default: Panel } = await vite.ssrLoadModule('/src/MemoryPanel.jsx');
  assert.equal(typeof Panel, 'function');
  const html = render(Panel, { context: { domain: 'research', question: '' } });
  assert.match(html, /<dialog[^>]*aria-label="研究记忆"/);
  assert.match(html, /role="status"[^>]*>正在读取本机记忆/);
  assert.doesNotMatch(html, /<article|添加记忆|已启用/);
});

test('the navigation count only reports items still awaiting confirmation', async () => {
  const { MemoryNavigation } = await vite.ssrLoadModule('/src/MemoryPanel.jsx');
  assert.equal(typeof MemoryNavigation, 'function');
  const html = render(MemoryNavigation, { state, page: 'pending' });
  assert.match(html, /<button[^>]*aria-current="page"[^>]*>[^]*?待确认[^]*?>1<\/span>/);
  assert.match(html, /关联预览/);
  assert.match(html, /主题关系/);
  assert.match(html, /判断复盘/);
  assert.match(html, /时间线/);
});

test('a manually saved conflict is routed to confirmation instead of presented as usable', () => {
  const command = { action: 'create', kind: candidate.kind, text: candidate.text };
  const previous = { ...state, items: [item] };
  assert.equal(typeof memory.savedAsPending, 'function');
  assert.equal(memory.savedAsPending(command, previous, state), true);
  assert.equal(memory.savedAsPending({ action: 'edit', id: 'm2' }, previous, state), true);
  assert.equal(memory.savedAsPending({ action: 'edit', id: 'm1' }, state, state), false);
  assert.equal(memory.savedAsPending(command, state, { ...state, items: [...state.items, { ...item, id: 'm3' }] }), false);
});

test('a replacement being edited cannot overwrite a second record, and superseded rows offer only deletion', async () => {
  const { MemoryRow, MemoryDetails } = await vite.ssrLoadModule('/src/MemoryList.jsx');
  const tools = { state };
  const conflict = render(MemoryRow, { item: { ...candidate, replaces: 'm0' }, tools });
  assert.doesNotMatch(conflict, /取代旧记忆|确认记忆/);
  assert.match(conflict, /编辑/);
  const old = render(MemoryDetails, { item: { ...item, status: 'superseded' }, tools });
  assert.doesNotMatch(old, /停用此来源/);
});

test('preview enforces the question bound and explains both local ranking and the model input limit', async () => {
  const { MemoryPreview } = await vite.ssrLoadModule('/src/MemoryViews.jsx');
  const context = { domain: 'research', question: '当前草稿' };
  const html = render(MemoryPreview, { state, context });
  assert.match(html, /maxlength="4000"/i);
  assert.match(html, /当前草稿/);
  assert.match(html, /最多.*4 条.*输入空间/);
  const overlong = render(MemoryPreview, { state, context: { ...context, question: 'X'.repeat(4001) } });
  assert.match(overlong, /请.*4000/);
  assert.match(overlong, /<button[^>]*disabled[^>]*>预览关联/);
  const paused = render(MemoryPreview, { state: { ...state, enabled: false }, context });
  assert.doesNotMatch(paused, /当前草稿|预览关联/);
  const source = { domain: 'research', id: 'a' };
  const blocked = render(MemoryPreview, { state: { ...state, blocked: [source] }, context: { ...context, ...source } });
  assert.doesNotMatch(blocked, /当前草稿|预览关联/);
});

test('disabling memory preserves history and pauses automatic collection across all workspaces', async () => {
  const { MemorySettings } = await vite.ssrLoadModule('/src/MemoryViews.jsx');
  const html = render(MemorySettings, { context: item.source, tools: { state: { ...state, enabled: false } } });
  assert.match(html, /不影响原有会话历史/);
  assert.match(html, /不再读取.*建议.*其他研究/);
  const auto = html.match(/<button[^>]*aria-label="自动建议记忆"[^>]*>/)?.[0];
  assert.match(auto, /disabled/);
  assert.match(auto, /aria-checked="false"/);
});
