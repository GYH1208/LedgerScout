import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeMemoryText } from '@ledgerscout/agent-runtime';
import { concepts, conflictLookup, memoryDomains, positionKeys, suggestions } from './memory-language.js';
import { lookupKeys, normalizeMemory, rankMemories } from './memory-recall.js';

const domains = ['research', 'ethereum', 'us-equity', 'observation', 'discovery'] as const;
export type Domain = typeof domains[number];
export function isDomain(value: unknown): value is Domain {
  return domains.some(domain => domain === value);
}
export type MemoryKind = 'preference' | 'judgment' | 'hypothesis' | 'fact' | 'todo';
type Origin = { domain: Domain; id: string };
export type MemorySource = Origin & { runId?: string; label?: string };
type Outcome = 'supported' | 'weakened' | 'uncertain';
type Version = { id: string; revision: number };
type Content = { kind: MemoryKind; text: string; tags?: string[]; expiresAt?: string | null };
export type MemoryItem = Version & {
  kind: MemoryKind; text: string; tags: string[];
  status: 'pending' | 'active' | 'superseded'; pinned: boolean;
  createdAt: string; updatedAt: string; expiresAt?: string; expired: boolean;
  source?: MemorySource; conflicts: string[]; replaces?: string;
  reviews: { at: string; outcome: Outcome; note: string }[];
};
export type MemoryState = { enabled: boolean; autoCapture: boolean; blocked: Origin[]; items: MemoryItem[] };
export type MemoryAction =
  | { action: 'settings'; enabled?: boolean; autoCapture?: boolean }
  | ({ action: 'block'; blocked: boolean } & Origin)
  | ({ action: 'create' } & Content)
  | ({ action: 'edit' } & Version & Partial<Content>)
  | ({ action: 'confirm' | 'delete' } & Version)
  | ({ action: 'pin'; pinned: boolean } & Version)
  | ({ action: 'supersede'; replaces: string } & Version)
  | ({ action: 'review'; outcome: Outcome; note: string } & Version);
export type RecallOptions = Partial<Origin> & {
  tags?: string[]; limit?: number; maxBytes?: number; ids?: readonly string[];
  include?: (source: MemorySource) => boolean;
  includeItem?: (item: MemoryItem) => boolean;
};
export type MemoryHit = { item: MemoryItem; reasons: string[]; score: number };

const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const fields = ['kind', 'text', 'tags', 'expiresAt'];
function valid(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_MEMORY');
}
function identity(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}
function origin(value: Origin) {
  valid(isDomain(value.domain) && identity(value.id));
}
function blockedBy(blocked: Origin[], value: Partial<Origin>) {
  return blocked.some(o => o.domain === value.domain && o.id === value.id);
}
function date(value: string | null | undefined) {
  if (value == null) return;
  valid(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value));
  return value;
}
function parse(input: unknown): MemoryAction {
  valid(input && typeof input === 'object' && !Array.isArray(input));
  const action = input as MemoryAction;
  const keys = (...extra: string[]) => valid(Object.keys(input).every(k => k === 'action' || extra.includes(k)));
  switch (action.action) {
    case 'settings':
      keys('enabled', 'autoCapture');
      valid(action.enabled !== undefined || action.autoCapture !== undefined);
      valid(action.enabled === undefined || typeof action.enabled === 'boolean');
      valid(action.autoCapture === undefined || typeof action.autoCapture === 'boolean');
      break;
    case 'block':
      keys('id', 'domain', 'blocked');
      origin(action);
      valid(typeof action.blocked === 'boolean');
      break;
    case 'create': keys(...fields); break;
    case 'edit':
      keys('id', 'revision', ...fields);
      valid(fields.some(k => Object.hasOwn(action, k)));
      break;
    case 'confirm': case 'delete': keys('id', 'revision'); break;
    case 'pin':
      keys('id', 'revision', 'pinned');
      valid(typeof action.pinned === 'boolean');
      break;
    case 'supersede':
      keys('id', 'revision', 'replaces');
      valid(identity(action.replaces) && action.replaces !== action.id);
      break;
    case 'review':
      keys('id', 'revision', 'outcome', 'note');
      valid(['supported', 'weakened', 'uncertain'].includes(action.outcome));
      break;
    default: throw Error('INVALID_MEMORY');
  }
  if (!['settings', 'block', 'create'].includes(action.action)) {
    valid('revision' in action && Number.isSafeInteger(action.revision) && action.revision > 0 && identity(action.id));
  }
  return action;
}

export class MemoryStore {
  private readonly db: DatabaseSync;
  constructor(base: string, private readonly secrets: string[] = []) {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const path = join(base, 'memory.sqlite');
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=2500; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON');
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version;
      if (version === 0 && !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) {
        this.transaction(() => this.db.exec([
          'CREATE TABLE settings(enabled INTEGER NOT NULL, auto_capture INTEGER NOT NULL)',
          'INSERT INTO settings VALUES(1, 1)',
          'CREATE TABLE blocked(domain TEXT, id TEXT, PRIMARY KEY(domain, id))',
          'CREATE TABLE memories(id TEXT PRIMARY KEY, body TEXT NOT NULL)',
          'CREATE TABLE terms(id TEXT REFERENCES memories(id) ON DELETE CASCADE, term TEXT, PRIMARY KEY(id, term)) WITHOUT ROWID',
          'CREATE INDEX term_memories ON terms(term)',
          'CREATE TABLE captured(digest TEXT PRIMARY KEY)',
          'PRAGMA user_version=1',
        ].join(';')));
      } else if (version !== 1 || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memories'").get()) {
        throw Error('Unsupported memory database schema');
      }
      chmodSync(path, 0o600);
    } catch (error) { this.db.close(); throw error; }
  }
  close() { if (this.db.isOpen) this.db.close(); }

  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try { fn(); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private settings() {
    const row = this.db.prepare('SELECT * FROM settings').get()!;
    const blocked = this.db.prepare('SELECT * FROM blocked').all() as Origin[];
    return { enabled: Boolean(row.enabled), autoCapture: Boolean(row.auto_capture), blocked: blocked.map(b => ({ ...b })) };
  }
  private items(where = '', ...args: string[]) {
    const today = calendar.format(Date.now());
    return this.db.prepare('SELECT body FROM memories ' + where + ' ORDER BY rowid DESC').all(...args).map(row => {
      const item = JSON.parse(String(row.body)) as MemoryItem;
      item.expired = !!item.expiresAt && item.expiresAt < today;
      item.conflicts = [];
      return item;
    });
  }
  private get(id: string) {
    const [item] = this.items('WHERE id=?', id);
    if (!item) throw Error('MEMORY_NOT_FOUND');
    return item;
  }
  private matching(keys: string[]) {
    return keys.length ? this.items(
      'WHERE id IN (SELECT id FROM terms WHERE term IN (SELECT value FROM json_each(?)))', JSON.stringify(keys),
    ) : [];
  }
  private available(item: MemoryItem, blocked: Origin[], { domain, include }: RecallOptions) {
    const domains = memoryDomains(item);
    return item.status === 'active' && !item.expired && (!domains.length || (domain !== undefined && domains.includes(domain))) &&
      (!item.source || (!blockedBy(blocked, item.source) && (!include || include(item.source))));
  }
  private conflicts(item: MemoryItem, except?: string) {
    const conflicts = conflictLookup(this.matching(positionKeys(item, true)));
    return conflicts(item).some(id => id !== except);
  }
  state(): MemoryState {
    const items = this.items();
    const conflicts = conflictLookup(items);
    for (const item of items) if (item.status === 'pending') item.conflicts = conflicts(item);
    return { ...this.settings(), items };
  }

  private field(value: string, max: number, optional = false) {
    valid(typeof value === 'string' && value.length <= max);
    const trimmed = value.trim();
    valid((optional || trimmed.length) && safeMemoryText(trimmed, this.secrets));
    return trimmed;
  }
  private content({ kind, text, tags = [], expiresAt }: Content) {
    valid(['preference', 'judgment', 'hypothesis', 'fact', 'todo'].includes(kind));
    valid(Array.isArray(tags) && tags.length <= 8);
    return { kind, text: this.field(text, 500), tags: [...new Set(tags.map(t => this.field(t, 32)))], expiresAt: date(expiresAt) };
  }
  private insert(content: Content, source?: MemorySource) {
    const now = new Date().toISOString();
    const item: MemoryItem = {
      ...this.content(content), id: 'm_' + randomUUID(), revision: 1,
      createdAt: now, updatedAt: now, source, status: source ? 'pending' : 'active',
      pinned: false, reviews: [], expired: false, conflicts: [],
    };
    if (!source && this.conflicts(item)) item.status = 'pending';
    this.save(item);
  }
  private save(entry: MemoryItem) {
    const { expired, conflicts, ...item } = entry;
    this.db.prepare('INSERT INTO memories VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(item.id, JSON.stringify(item));
    // Update the sparse index in the same transaction as the document. A
    // dispatch reads only candidate rows and rechecks expiry and consent.
    this.db.prepare('DELETE FROM terms WHERE id=?').run(item.id);
    if (item.status === 'active') {
      const keys = lookupKeys(item.text, item.tags, item.kind === 'preference' || item.pinned);
      this.db.prepare('INSERT INTO terms SELECT ?,value FROM json_each(?)')
        .run(item.id, JSON.stringify([...keys, ...positionKeys(entry)]));
    }
  }
  private update(item: MemoryItem) {
    this.save({ ...item, revision: item.revision + 1, updatedAt: new Date().toISOString() });
  }

  apply(input: unknown) {
    const action = parse(input);
    this.transaction(() => {
      if (action.action === 'settings') {
        const settings = this.settings();
        this.db.prepare('UPDATE settings SET enabled=?, auto_capture=?')
          .run(Number(action.enabled ?? settings.enabled), Number(action.autoCapture ?? settings.autoCapture));
        return;
      }
      if (action.action === 'block') {
        if (action.blocked) valid(safeMemoryText(action.id, this.secrets));
        this.db.prepare(action.blocked ? 'INSERT OR IGNORE INTO blocked VALUES(?, ?)' : 'DELETE FROM blocked WHERE domain=? AND id=?')
          .run(action.domain, action.id);
        return;
      }
      if (action.action === 'create') return this.insert(action);
      const item = this.get(action.id);
      if (item.revision !== action.revision) throw Error('STALE_MEMORY');
      if (action.action === 'delete') {
        this.db.prepare('DELETE FROM memories WHERE id=?').run(item.id);
        for (const next of this.items("WHERE json_extract(body,'$.replaces')=?", item.id)) this.update({ ...next, replaces: undefined });
        return;
      }
      valid(item.status !== 'superseded');
      if (action.action === 'edit') {
        const updated = { ...item, ...this.content({ ...item, ...action }) };
        if (this.conflicts(updated)) {
          updated.status = 'pending';
          updated.pinned = false;
        }
        return this.update(updated);
      }
      valid(!item.expired);
      if (action.action === 'confirm') {
        valid(item.status === 'pending' && !this.conflicts(item));
        item.status = 'active';
      } else if (action.action === 'supersede') {
        const old = this.get(action.replaces);
        const previous = memoryDomains(old), next = memoryDomains(item);
        valid((!previous.length && !next.length) || previous.some(domain => next.includes(domain)));
        valid(old.status === 'active' && !item.replaces && !this.conflicts(item, old.id));
        this.update({ ...old, status: 'superseded', pinned: false });
        item.status = 'active';
        item.replaces = old.id;
      } else {
        valid(item.status === 'active');
        if (action.action === 'pin') item.pinned = action.pinned;
        if (action.action === 'review') {
          item.reviews.push({ at: new Date().toISOString(), outcome: action.outcome, note: this.field(action.note, 300, true) });
        }
      }
      this.update(item);
    });
  }

  capture(
    source: MemorySource,
    question: string,
    options: Partial<Omit<Content, 'expiresAt'>> = {},
    include?: RecallOptions['include'],
  ) {
    const { enabled, autoCapture, blocked } = this.settings();
    if (!enabled || !autoCapture || blockedBy(blocked, source)) return;
    origin(source);
    const { domain, id, runId, label } = source;
    valid(!runId || identity(runId));
    if (![id, runId ?? ''].every(x => safeMemoryText(x, this.secrets))) return;
    const provenance: MemorySource = { domain, id, runId };
    if (label && label.length <= 80 && safeMemoryText(label, this.secrets)) provenance.label = label.trim();
    const input = options.text ?? question;
    if (!input?.trim() || input.length > 4000 || !safeMemoryText(input, this.secrets)) return;
    const candidates = options.text === undefined ? suggestions(input) : [{ text: input.trim(), kind: options.kind ?? 'judgment' }];
    if (!candidates.length || options.tags?.some(tag => !safeMemoryText(tag, this.secrets))) return;
    this.transaction(() => {
      for (const { text, kind } of candidates) {
        if (text.length > 500) continue;
        const { companies, topics } = concepts(text);
        const tags = [...new Set([...(options.tags ?? []), ...companies, ...topics])].slice(0, 8);
        if (kind === 'preference') {
          // Identical preferences share at least one index key. Check the
          // full text and tag set before skipping; never merge provenance.
          const key = lookupKeys(text, [], true)[0]!;
          const phrase = normalizeMemory(text);
          if (this.matching([key]).some(item =>
            item.kind === kind && normalizeMemory(item.text) === phrase &&
            item.tags.length === tags.length && tags.every(tag => item.tags.includes(tag)) &&
            this.available(item, blocked, { domain, include }))) continue;
        }
        // Keep only a fingerprint after deletion so a retry of the same
        // conversation cannot re-create a dismissed suggestion.
        const digest = createHash('sha256').update(JSON.stringify([domain, id, kind, text.normalize('NFKC').toLowerCase()])).digest('hex');
        if (!this.db.prepare('INSERT OR IGNORE INTO captured VALUES(?)').run(digest).changes) continue;
        this.insert({ text, kind, tags }, provenance);
      }
    });
  }
  recall(query: string, options: RecallOptions = {}): MemoryHit[] {
    const limit = options.limit ?? 5;
    valid(Number.isInteger(limit) && limit > 0 && limit <= 12);
    valid(typeof query === 'string' && query.length <= 4000);
    const { enabled, blocked } = this.settings();
    if (!enabled || blockedBy(blocked, options)) return [];
    // Later calls in a running task are restricted to its original shortlist.
    // No cached text survives edits, revocation or expiry.
    const candidates = options.ids === undefined
      ? this.matching(lookupKeys(query, options.tags ?? [], true))
      : this.items('WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(options.ids));
    const eligible = candidates.filter(item => this.available(item, blocked, options) &&
      safeMemoryText(item.text, this.secrets) && (!options.includeItem || options.includeItem(item)));
    return rankMemories(query, eligible, options, limit);
  }
}
