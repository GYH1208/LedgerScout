import type { DatabaseSync } from 'node:sqlite';
import type { TaskKind } from '@ledgerscout/agent-runtime';

export type HistoryFilter = 'all' | 'starred' | 'trash';
export type SessionAction = 'rename' | 'star' | 'unstar' | 'trash' | 'restore';

// Store reversible sidebar preferences in the existing meta table. Jobs, evidence
// and recovery checkpoints stay untouched when a conversation is removed.
export class HistoryIndex {
  constructor(private db: DatabaseSync) {}

  page(query = '', filter: HistoryFilter = 'all', offset = 0, id?: string) {
    const rows = this.db.prepare(`
      SELECT s.id,s.kind,s.title,s.date,star.key IS NOT NULL AS starred,
        MAX(j.created_at) AS latest,MAX(j.seq) AS tie,COUNT(*) AS turns
      FROM sessions s JOIN jobs j ON j.session_id=s.id
      LEFT JOIN meta star ON star.key='star:'||s.id
      LEFT JOIN meta trash ON trash.key='trash:'||s.id
      WHERE trash.key IS ${filter === 'trash' ? 'NOT NULL' : 'NULL'}
      ${filter === 'starred' ? 'AND star.key IS NOT NULL' : ''}
      ${id ? 'AND s.id=?' : ''}
      ${query ? `AND (instr(lower(s.title),lower(?)) OR EXISTS (
        SELECT 1 FROM jobs x WHERE x.session_id=s.id AND
        (instr(lower(x.question),lower(?)) OR instr(lower(json_extract(x.result_json,'$.answer')),lower(?)))
      ))` : ''}
      GROUP BY s.id ORDER BY latest DESC,tie DESC LIMIT 31 OFFSET ?
    `).all(...(id ? [id] : []), ...(query ? [query,query,query] : []), offset);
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
