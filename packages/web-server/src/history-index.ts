import type { DatabaseSync } from 'node:sqlite';
import type { TaskKind } from '@ledgerscout/agent-runtime';

export type HistoryFilter = 'all' | 'starred' | 'trash';
export type SessionAction = 'rename' | 'star' | 'unstar' | 'trash' | 'restore';

// Extract only searchable text, once per write. Trigrams preserve arbitrary
// substrings (including Chinese) without treating user input as FTS syntax.
export function installHistorySearch(db: DatabaseSync) {
  const fts = db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get()!.enabled;
  const projection = "new.seq, new.session_id, lower(new.question), lower(json_extract(new.result_json,'$.answer'))";
  db.exec(fts
    ? "CREATE VIRTUAL TABLE IF NOT EXISTS history_search USING fts5(session_id UNINDEXED, question, answer, tokenize='trigram case_sensitive 1')"
    : 'CREATE TABLE IF NOT EXISTS history_search(rowid INTEGER PRIMARY KEY, session_id TEXT, question TEXT, answer TEXT)');
  db.exec(`
    CREATE INDEX IF NOT EXISTS history_order ON jobs(session_id, created_at DESC, seq DESC);
    INSERT OR REPLACE INTO history_search(rowid,session_id,question,answer)
      SELECT ${projection} FROM jobs AS new;
    CREATE TRIGGER IF NOT EXISTS search_insert AFTER INSERT ON jobs BEGIN
      INSERT INTO history_search(rowid,session_id,question,answer) VALUES (${projection});
    END;
    CREATE TRIGGER IF NOT EXISTS search_update AFTER UPDATE OF question,result_json,session_id ON jobs BEGIN
      DELETE FROM history_search WHERE rowid=old.seq;
      INSERT INTO history_search(rowid,session_id,question,answer) VALUES (${projection});
    END;
    CREATE TRIGGER IF NOT EXISTS search_delete AFTER DELETE ON jobs BEGIN
      DELETE FROM history_search WHERE rowid=old.seq;
    END;
  `);
}

// Store reversible sidebar preferences in the existing meta table. Jobs, evidence
// and recovery checkpoints stay untouched when a conversation is removed.
export class HistoryIndex {
  private readonly indexed: boolean;
  constructor(private db: DatabaseSync) {
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE name='history_search'").get();
    this.indexed = String(table?.sql).includes('USING fts5');
  }

  page(query = '', filter: HistoryFilter = 'all', offset = 0, id?: string) {
    // One- and two-character terms have no trigrams. Scan the smaller text
    // projection for these queries, without parsing evidence or partial JSON.
    const match = this.indexed && Array.from(query).length >= 3 && !query.includes('\0');
    const matches = match
      ? 'SELECT x.session_id FROM history_search JOIN jobs x ON x.seq=history_search.rowid WHERE history_search MATCH lower(?)'
      : 'SELECT session_id FROM history_search WHERE instr(question,lower(?)) OR instr(answer,lower(?))';
    const args = match ? [query, '"' + query.replaceAll('"','""') + '"'] : [query,query,query];
    const rows = this.db.prepare(`
      SELECT s.id,s.kind,s.title,s.date,star.key IS NOT NULL AS starred,
        MAX(j.created_at) AS latest,MAX(j.seq) AS tie,COUNT(*) AS turns
      FROM sessions s JOIN jobs j ON j.session_id=s.id
      LEFT JOIN meta star ON star.key='star:'||s.id
      LEFT JOIN meta trash ON trash.key='trash:'||s.id
      WHERE trash.key IS ${filter === 'trash' ? 'NOT NULL' : 'NULL'}
      ${filter === 'starred' ? 'AND star.key IS NOT NULL' : ''}
      ${id ? 'AND s.id=?' : ''}
      ${query ? `AND (instr(lower(s.title),lower(?)) OR s.id IN (
        ${matches}
      ))` : ''}
      GROUP BY s.id ORDER BY latest DESC,tie DESC LIMIT 31 OFFSET ?
    `).all(...(id ? [id] : []), ...(query ? args : []), offset);
    return {
      hasMoreSessions: rows.length > 30,
      sessions: rows.slice(0,30).map(row => ({
        id: String(row.id), title: String(row.title), date: String(row.date),
        researchDomain: String(row.kind) as TaskKind, kind: String(row.kind) as TaskKind,
        starred: Boolean(row.starred), turnCount: Number(row.turns),
      })),
    };
  }
  trashed(id: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM meta WHERE key=?').get('trash:' + id));
  }
  change(id: string, action: SessionAction, title: string) {
    if (action === 'rename') {
      this.db.prepare('UPDATE sessions SET title=? WHERE id=?').run(title,id);
      return;
    }
    const key = (action === 'star' || action === 'unstar' ? 'star:' : 'trash:') + id;
    if (action === 'star' || action === 'trash')
      this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,'1')").run(key);
    else this.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  }
  running() {
    const job = this.db.prepare("SELECT id,session_id,progress_json FROM jobs WHERE status='loading'").get();
    return job ? { id: String(job.id), sessionId: String(job.session_id), progress: JSON.parse(String(job.progress_json)) } : null;
  }
}
