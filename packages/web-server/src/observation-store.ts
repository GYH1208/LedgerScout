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
  type ExploreInput,
  type Observation,
  type ObservationCheck,
  type ObservationVersion,
  type DecisionInput,
} from '../../equity-data/src/observation-types.js';
import { assertBaseline } from './observation-comparison.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const beijingDate = (time = Date.now()) => new Date(time + 8 * 3600000).toISOString().slice(0, 10);
function validDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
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
  if ((horizonMonths !== 12 && horizonMonths !== 24) || !validDate(nextCheck))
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
  migrate(base: string, schema: 0 | 1 | 2) {
    if (schema === 1) {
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
    this.transaction(() => {
      if (schema !== 2)
        this.db.exec(`
   CREATE TABLE observations(id TEXT PRIMARY KEY,question TEXT NOT NULL,created_at TEXT NOT NULL);
   CREATE TABLE observation_jobs(job_id TEXT PRIMARY KEY REFERENCES discovery_jobs(id),observation_id TEXT NOT NULL REFERENCES observations(id));
   CREATE INDEX observation_by_id ON observation_jobs(observation_id);
   CREATE TABLE observation_versions(observation_id TEXT NOT NULL REFERENCES observations(id),version INTEGER NOT NULL,body TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(observation_id,version));
   CREATE TABLE observation_decisions(job_id TEXT PRIMARY KEY REFERENCES observation_jobs(job_id),body TEXT NOT NULL,hash TEXT NOT NULL);
   PRAGMA user_version=2;
  `);
      // Append-only extension for v2 libraries. Previously confirmed bodies and hashes stay intact.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS observation_checks(
          id INTEGER PRIMARY KEY, observation_id TEXT NOT NULL, version INTEGER NOT NULL,
          body TEXT NOT NULL, hash TEXT NOT NULL,
          FOREIGN KEY(observation_id,version) REFERENCES observation_versions(observation_id,version)
        );
        CREATE INDEX IF NOT EXISTS checks_by_version ON observation_checks(observation_id,version);
      `);
    });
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
  list(before = Number.MAX_SAFE_INTEGER, filter: 'all' | 'due' | 'pending' | 'conflict' = 'all') {
    if (!Number.isSafeInteger(before) || before < 1) throw Error('Invalid observation cursor');
    const today = beijingDate();
    const dueRecords = `
      SELECT v.observation_id AS id, v.rowid AS version_id, json_extract(coalesce(c.body,v.body),'$.nextCheck') AS due_date
      FROM observation_versions v
      LEFT JOIN observation_checks c ON c.id=(
        SELECT max(id) FROM observation_checks WHERE observation_id=v.observation_id AND version=v.version
      )
      WHERE v.version=(SELECT max(version) FROM observation_versions WHERE observation_id=v.observation_id)
        AND due_date<=?`;

    // Keep the potentially large job bodies in SQLite. Only the matching IDs
    // reach the page, whose versions and checks are verified by effectiveVersion.
    const finished = `
      FROM observation_jobs link JOIN discovery_jobs j ON j.id=link.job_id
      WHERE link.observation_id=o.id AND j.resumed_by IS NULL
        AND json_extract(j.body,'$.status') IN ('completed','partial')
        AND json_extract(j.body,'$.explore.stage')='done'`;
    const thisVersion = `json_extract(j.body,'$.input.explore.expectedVersion')=coalesce(v.version,0)`;
    // Use the latest finished run for the current version, including the one
    // that established it. Rejecting a draft leaves its comparison on record.
    const review = `(
      SELECT CASE
        WHEN json_type(j.body,'$.explore.comparison.conflict')='object'
          OR json_extract(j.body,'$.explore.comparison.conflictPeriod') IN ('previous','current') THEN 'conflict'
        WHEN json_extract(j.body,'$.explore.comparison.direction') IN ('insufficient','not-comparable')
          OR json_extract(j.body,'$.explore.outcome')='insufficient' THEN 'pending'
        ELSE 'settled' END
      ${finished}
        AND (${thisVersion} OR j.id=json_extract(v.body,'$.jobId'))
      ORDER BY link.rowid DESC LIMIT 1
    )`;
    const pending = `
      EXISTS (
        SELECT value FROM json_each(v.body,'$.gaps')
        EXCEPT
        SELECT resolved.value FROM observation_checks c, json_each(c.body,'$.resolvedGaps') resolved
        WHERE c.observation_id=o.id AND c.version=v.version
      ) OR EXISTS (
        SELECT 1 ${finished} AND ${thisVersion}
          AND json_extract(j.body,'$.explore.outcome')='draft'
          AND json_type(j.body,'$.explore.brief')='object'
          AND NOT EXISTS (SELECT 1 FROM observation_decisions d WHERE d.job_id=j.id)
      ) OR ${review} IN ('conflict','pending')`;
    const current = `
      LEFT JOIN observation_versions v ON v.rowid=(
        SELECT rowid FROM observation_versions WHERE observation_id=o.id ORDER BY version DESC LIMIT 1
      )`;
    const scope = {
      all: '',
      due: `AND o.id IN (SELECT id FROM (${dueRecords}))`,
      pending: `AND (${pending})`,
      conflict: `AND ${review}='conflict'`,
    }[filter];
    const rows = this.db
      .prepare(`SELECT o.rowid, o.id FROM observations o
        ${filter === 'pending' || filter === 'conflict' ? current : ''}
        WHERE o.rowid<? ${scope} ORDER BY o.rowid DESC LIMIT 21`)
      .all(before, ...(filter === 'due' ? [today] : []));
    const summary = (row: Row) => {
      const item = this.get(String(row.id))!;
      const latestJobId = this.db
        .prepare('SELECT job_id FROM observation_jobs WHERE observation_id=? ORDER BY rowid DESC LIMIT 1')
        .get(item.id)?.job_id;
      return { ...item, latestJobId, latest: this.effectiveVersion(item.id, item.version) };
    };
    const due =
      filter === 'all' && before === Number.MAX_SAFE_INTEGER
        ? this.db
            .prepare(`${dueRecords} ORDER BY due_date,version_id DESC LIMIT 20`)
            .all(today)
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
  reusableDraft(input: ExploreInput) {
    if (input.mode !== 'verify' || input.web || !input.notes.length) return;
    const wanted = { ...input, strategy: input.strategy ?? 'roles' };
    for (const jobId of this.jobsFor(input.observationId)) {
      const job = this.job(jobId);
      const prior = job?.input.explore;
      if (!job || prior?.observationId !== input.observationId) throw Error('Invalid observation history');
      if (prior.expectedVersion < input.expectedVersion) break;
      if (
        !job.symbols.length &&
        (job.status === 'completed' || job.status === 'partial') &&
        job.explore?.stage === 'done' &&
        job.explore.outcome === 'draft' &&
        job.explore.brief &&
        isDeepStrictEqual({ ...prior, strategy: prior.strategy ?? 'roles' }, wanted)
      )
        return jobId;
    }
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
  checks(id: string, version?: number): ObservationCheck[] {
    const rows =
      version === undefined
        ? this.db.prepare('SELECT * FROM observation_checks WHERE observation_id=? ORDER BY id').all(id)
        : this.db
            .prepare('SELECT * FROM observation_checks WHERE observation_id=? AND version=? ORDER BY id')
            .all(id, version);
    return rows.map((row) => {
      const { observationId, ...check } = read<ObservationCheck & { observationId: string }>(row);
      if (observationId !== id || check.version !== row.version)
        throw Error('Observation check identity mismatch');
      return check;
    });
  }
  private review(id: string, version: number) {
    const saved = this.version(id, version);
    if (!saved) return;
    const checks = this.checks(id, version);
    const last = checks.at(-1);
    const resolved = new Set(checks.flatMap((c) => c.resolvedGaps));
    const effective = {
      ...saved,
      nextCheck: last?.nextCheck ?? saved.nextCheck,
      gaps: saved.gaps.filter((gap) => !resolved.has(gap)),
    };
    return { effective, last, resolved };
  }
  effectiveVersion(id: string, version: number) {
    return this.review(id, version)?.effective;
  }
  check(id: string, raw: unknown): ObservationCheck {
    const {
      expectedVersion,
      nextCheck,
      resolvedGaps = [],
    } = fields(raw, ['expectedVersion', 'nextCheck', 'resolvedGaps']);
    if (
      typeof expectedVersion !== 'number' ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0 ||
      !validDate(nextCheck) ||
      !Array.isArray(resolvedGaps) ||
      new Set(resolvedGaps).size !== resolvedGaps.length
    )
      throw Error('Invalid observation check');
    return this.transaction(() => {
      if (this.get(id)?.version !== expectedVersion) throw Error('Stale observation version');
      const prior = this.review(id, expectedVersion);
      const now = Date.now();
      if (!prior) throw Error('Invalid observation check');
      if (nextCheck <= beijingDate(now)) throw Error('Invalid next check date');
      const { last, effective } = prior;
      if (
        last?.nextCheck === nextCheck &&
        beijingDate(Date.parse(last.checkedAt)) === beijingDate(now) &&
        isDeepStrictEqual(last.resolvedGaps, resolvedGaps)
      )
        return last;
      const active = new Set(effective.gaps);
      if (resolvedGaps.some((gap) => !active.has(gap))) throw Error('Invalid resolved gap');
      const check = {
        version: expectedVersion,
        nextCheck,
        checkedAt: new Date(now).toISOString(),
        resolvedGaps,
      };
      const body = JSON.stringify({ observationId: id, ...check });
      this.db
        .prepare('INSERT INTO observation_checks(observation_id,version,body,hash) VALUES(?,?,?,?)')
        .run(id, expectedVersion, body, hash(body));
      return check;
    });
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
      if (input.baseline && input.priorJobId) assertBaseline(input, this.job(input.priorJobId));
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
        const { edit } = input;
        if (brief.signalWarning &&
          edit.view === (brief.claim ?? brief.focus).trim() &&
          (['subject', 'basis', 'period', 'supports', 'weakens'] as const).every(
            key => edit.signal[key] === brief.signal[key].trim()
          )
        ) throw Error('Invalid observation signal');
        if (input.edit.nextCheck <= beijingDate()) throw Error('Invalid next check date');
        const prior = this.review(id, observation.version);
        // A draft can predate a check. Never copy its inherited resolved gaps back
        // into the next version. This run's collection warnings still apply.
        const gaps = brief.gaps.filter((gap) => !prior?.resolved.has(gap));
        result = {
          observationId: id,
          version: observation.version + 1,
          jobId: job.id,
          confirmedAt: new Date().toISOString(),
          ...input.edit,
          gaps: [...new Set([...(prior?.effective.gaps ?? []), ...job.gaps, ...gaps])],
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
