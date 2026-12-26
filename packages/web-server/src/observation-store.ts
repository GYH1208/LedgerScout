import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import {
  fields,
  parseExplore,
  parseSignal,
  requiredText,
  type Observation,
  type ObservationVersion,
  type DecisionInput,
} from '../../equity-data/src/observation-types.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const today = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
type Row = Record<string, unknown>;
function read<T>(row: Row): T {
  const body = String(row.body);
  if (hash(body) !== row.hash) throw Error('Observation record integrity failure');
  return JSON.parse(body);
}
type Decision = { input: DecisionInput; version?: number };
function decision(raw: unknown): DecisionInput {
  const { jobId, expectedVersion, decision, edit } = fields(raw, [
    'jobId',
    'expectedVersion',
    'decision',
    'edit',
  ]);
  if (
    typeof jobId !== 'string' ||
    !/^j_[\w-]{1,90}$/.test(jobId) ||
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0
  )
    throw Error('Invalid decision');
  if (decision === 'reject' && edit === undefined) return { jobId, expectedVersion, decision };
  if (decision !== 'accept') throw Error('Invalid decision');
  const { view, signal, nextCheck, horizonMonths } = fields(edit, [
    'view',
    'signal',
    'nextCheck',
    'horizonMonths',
  ]);
  if (
    (horizonMonths !== 12 && horizonMonths !== 24) ||
    typeof nextCheck !== 'string' ||
    !/^\d{4}-\d\d-\d\d$/.test(nextCheck) ||
    !Number.isFinite(Date.parse(nextCheck)) ||
    new Date(nextCheck).toISOString().slice(0, 10) !== nextCheck
  )
    throw Error('Invalid review date');
  return {
    jobId,
    expectedVersion,
    decision,
    edit: { view: requiredText(view), signal: parseSignal(signal), nextCheck, horizonMonths },
  };
}

export class ObservationStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: <T>(fn: () => T) => T,
    private readonly job: (id: string) => DiscoveryJob | undefined
  ) {}
  migrate(base: string, backup: boolean) {
    if (backup) {
      const path = join(base, 'discovery-before-v2-' + randomUUID() + '.sqlite');
      this.db.exec("VACUUM INTO '" + path.replaceAll("'", "''") + "'");
      const copy = new DatabaseSync(path, { readOnly: true });
      try {
        if (
          copy.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
          copy.prepare('PRAGMA user_version').get()?.user_version !== 1
        )
          throw Error('Discovery backup integrity failure');
        copy.prepare('SELECT id FROM discovery_theses LIMIT 1').get();
      } finally {
        copy.close();
      }
    }
    this.transaction(() =>
      this.db.exec(`
   CREATE TABLE observations(id TEXT PRIMARY KEY,question TEXT NOT NULL,created_at TEXT NOT NULL);
   CREATE TABLE observation_jobs(job_id TEXT PRIMARY KEY REFERENCES discovery_jobs(id),observation_id TEXT NOT NULL REFERENCES observations(id));
   CREATE INDEX observation_by_id ON observation_jobs(observation_id);
   CREATE TABLE observation_versions(observation_id TEXT NOT NULL REFERENCES observations(id),version INTEGER NOT NULL,body TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(observation_id,version));
   CREATE TABLE observation_decisions(job_id TEXT PRIMARY KEY REFERENCES observation_jobs(job_id),body TEXT NOT NULL,hash TEXT NOT NULL);
   PRAGMA user_version=2;
  `)
    );
  }
  create(question: string): Observation {
    const item = {
      id: 'obs_' + randomUUID(),
      question: requiredText(question),
      createdAt: new Date().toISOString(),
      version: 0,
    };
    this.db.prepare('INSERT INTO observations VALUES(?,?,?)').run(item.id, item.question, item.createdAt);
    return item;
  }
  get(id: string): Observation | undefined {
    const row = this.db
      .prepare(
        'SELECT *, (SELECT max(version) FROM observation_versions WHERE observation_id=o.id) AS version FROM observations o WHERE id=?'
      )
      .get(id);
    if (row)
      return {
        id,
        question: String(row.question),
        createdAt: String(row.created_at),
        version: Number(row.version ?? 0),
      };
  }
  list(before = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(before) || before < 1) throw Error('Invalid observation cursor');
    const rows = this.db
      .prepare('SELECT rowid,id FROM observations WHERE rowid<? ORDER BY rowid DESC LIMIT 21')
      .all(before);
    const summary = (row: Row) => {
      const item = this.get(String(row.id))!;
      const latestJobId = this.db
        .prepare('SELECT job_id FROM observation_jobs WHERE observation_id=? ORDER BY rowid DESC LIMIT 1')
        .get(item.id)?.job_id;
      return { ...item, latestJobId, latest: this.version(item.id, item.version) };
    };
    const due =
      before === Number.MAX_SAFE_INTEGER
        ? this.db
            .prepare(
              `SELECT observation_id AS id FROM observation_versions v
    WHERE version=(SELECT max(version) FROM observation_versions WHERE observation_id=v.observation_id)
    AND json_extract(body,'$.nextCheck')<=? ORDER BY json_extract(body,'$.nextCheck'),rowid DESC LIMIT 20`
            )
            .all(today())
            .map(summary)
        : [];
    return {
      items: rows.slice(0, 20).map(summary),
      due,
      ...(rows.length > 20 ? { next: Number(rows[19]!.rowid) } : {}),
    };
  }
  jobsFor(id: string) {
    return this.db
      .prepare('SELECT job_id FROM observation_jobs WHERE observation_id=? ORDER BY rowid DESC')
      .all(id)
      .map((r) => String(r.job_id));
  }
  version(id: string, v: number) {
    if (!v) return;
    const row = this.db
      .prepare('SELECT * FROM observation_versions WHERE observation_id=? AND version=?')
      .get(id, v);
    if (row) {
      const result = read<ObservationVersion>(row);
      if (result.version !== v || result.observationId !== id) throw Error('Observation identity mismatch');
      return result;
    }
  }
  versions(id: string) {
    return this.db
      .prepare('SELECT version FROM observation_versions WHERE observation_id=? ORDER BY version')
      .all(id)
      .map((r) => this.version(id, Number(r.version))!);
  }
  decisions(id: string) {
    return this.db
      .prepare(
        'SELECT d.* FROM observation_decisions d JOIN observation_jobs j ON d.job_id=j.job_id WHERE observation_id=? ORDER BY d.rowid'
      )
      .all(id)
      .map((row) => {
        const { input, version } = read<Decision>(row);
        if (input.jobId !== row.job_id) throw Error('Decision identity mismatch');
        return { jobId: input.jobId, decision: input.decision, version };
      });
  }
  // Called inside the same write transaction as the job and its resume claim.
  link(job: DiscoveryJob, prior?: DiscoveryJob) {
    const input = parseExplore(job.input.explore);
    const observation = this.get(input.observationId);
    const state = job.explore,
      old = prior?.explore;
    if (
      !observation ||
      observation.question !== job.input.question ||
      !state ||
      !Array.isArray(state.passages) ||
      !state.roles ||
      !isDeepStrictEqual(input, job.input.explore) ||
      job.symbols.length > 3 ||
      job.input.members.length !== job.symbols.length ||
      job.input.companies.length !== job.symbols.length ||
      job.input.thesisId ||
      job.input.thesisVersion ||
      job.input.previousCompanies ||
      job.opportunities.length ||
      job.extractions.length ||
      job.proposalId ||
      job.input.companies.some(
        (c) =>
          c.documentIds.length > 2 ||
          !job.input.members.some(
            (m) =>
              m.symbol === c.symbol &&
              m.verification === 'verified' &&
              m.cik === c.snapshot.security.cik &&
              c.snapshot.security.kind === 'common-stock'
          )
      ) ||
      (input.mode === 'frame'
        ? job.symbols.length ||
          state.passages.length ||
          Object.keys(state.roles).length ||
          state.collection ||
          (state.brief && state.brief.decision !== 'hypothesis')
        : !job.symbols.length && !input.notes.length && !input.web)
    )
      throw Error('Invalid observation job identity');
    if (!prior) {
      if (
        observation.version !== input.expectedVersion ||
        this.version(observation.id, observation.version)?.jobId !== input.priorJobId
      )
        throw Error('Stale observation version');
      this.db.prepare('INSERT INTO observation_jobs VALUES(?,?)').run(job.id, observation.id);
    } else if (
      !old ||
      (old.materialKey && old.materialKey !== state.materialKey) ||
      (old.collection?.frozen && !isDeepStrictEqual(state.collection, old.collection)) ||
      ((old.materialKey || old.passages.length) && !isDeepStrictEqual(state.passages, old.passages)) ||
      Object.values(old.roles).some((r) => !isDeepStrictEqual(r, state.roles[r.role])) ||
      ((old.stage === 'done' || prior.status !== 'loading') && !isDeepStrictEqual(old, state))
    )
      throw Error('Changed frozen observation');
  }
  decide(id: string, raw: unknown): ObservationVersion | null {
    const input = decision(raw);
    return this.transaction(() => {
      const job = this.job(input.jobId),
        observation = this.get(id);
      const base = job?.input.explore,
        brief = job?.explore?.brief;
      if (
        !observation ||
        !job ||
        base?.observationId !== id ||
        !brief ||
        job.explore?.outcome !== 'draft' ||
        job.explore.stage !== 'done' ||
        !(job.status === 'completed' || (job.status === 'partial' && (job.gaps.length || brief.gaps.length)))
      )
        throw Error('Invalid observation draft');
      const row = this.db.prepare('SELECT * FROM observation_decisions WHERE job_id=?').get(job.id);
      if (row) {
        const previous = read<Decision>(row);
        if (!isDeepStrictEqual(previous.input, input)) throw Error('Already decided');
        return previous.version ? this.version(id, previous.version)! : null;
      }
      if (input.expectedVersion !== observation.version || input.expectedVersion !== base.expectedVersion)
        throw Error('Stale observation version');
      let result: ObservationVersion | null = null;
      if (input.decision === 'accept') {
        if (input.edit.nextCheck <= today()) throw Error('Invalid next check date');
        const prior = this.version(id, observation.version);
        result = {
          observationId: id,
          version: observation.version + 1,
          jobId: job.id,
          confirmedAt: new Date().toISOString(),
          ...input.edit,
          gaps: [...new Set([...(prior?.gaps ?? []), ...job.gaps, ...brief.gaps])],
        };
        const body = JSON.stringify(result);
        this.db
          .prepare('INSERT INTO observation_versions VALUES(?,?,?,?)')
          .run(id, result.version, body, hash(body));
      }
      const body = JSON.stringify({ input, version: result?.version });
      this.db.prepare('INSERT INTO observation_decisions VALUES(?,?,?)').run(job.id, body, hash(body));
      return result;
    });
  }
}
