import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelRequest, RequestModel } from '../../agent-runtime/src/types.js';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type { Observation, ObservationVersion, TextNote } from '../../equity-data/src/observation-types.js';
import { post, start } from './support.js';
import { observationCases, offlineObservationModel } from './fixtures/observations.js';
import { runPilot } from '../scripts/observation-pilot.js';

const scenario = (id: string) => observationCases.find((c) => c.id === id)!;
const paid = scenario('testing-paid');
const path = '/api/equity/discovery';

async function workspace(t: test.TestContext, model: RequestModel = offlineObservationModel) {
  const dir = await mkdtemp(join(tmpdir(), 'observation-acceptance-'));
  const calls: ModelRequest[] = [];
  let network = 0;
  const local = await start(dir, undefined, {
    config: () => ({
      fmpKey: '',
      secUserAgent: '',
      timeoutMs: 1000,
      maxRetries: 0,
      dailyLimit: 200,
      outputDirectory: dir,
    }),
    request: async (request) => {
      calls.push(request);
      return model(request);
    },
    fetch: async () => {
      network++;
      throw Error('offline');
    },
  });
  t.after(async () => {
    await local.close();
    await rm(dir, { force: true, recursive: true });
    assert.equal(network, 0);
    assert.ok(calls.every((c) => !c.tools.length));
    assert.doesNotMatch(JSON.stringify(calls), /expectedDecision|requiredQuote|forbiddenClaims/);
  });
  async function create(question: string) {
    const reply = await post(local.base, path + '/observations', { question });
    assert.equal(reply.status, 201);
    return (await reply.json()) as Observation;
  }
  async function get<T>(url: string) {
    const reply = await fetch(local.base + path + url);
    assert.equal(reply.status, 200, url);
    return (await reply.json()) as T;
  }
  async function verify(observation: Observation, notes: TextNote[], expectedVersion = 0) {
    const accepted = await post(local.base, path + '/observations/' + observation.id + '/run', {
      mode: 'verify',
      expectedVersion,
      notes,
    });
    assert.equal(accepted.status, 202);
    const { jobId } = (await accepted.json()) as { jobId: string };
    for (let i = 0; i < 250; i++) {
      const job = await get<DiscoveryJob>('/jobs/' + jobId);
      if (job.status !== 'loading') return job;
      await delay(10);
    }
    throw Error('Observation did not finish');
  }
  const decide = (id: string, decision: unknown) =>
    post(local.base, path + '/observations/' + id + '/decisions', decision);
  return { calls, create, verify, get, decide };
}

function selectedFacts(job: DiscoveryJob) {
  const state = job.explore!;
  assert.ok(state.brief, JSON.stringify(job.errors));
  const findings = Object.values(state.roles).flatMap((r) => r.findings);
  return [...state.brief.pro, ...state.brief.contra].flatMap((id) => findings.find((f) => f.id === id)!.refs);
}

test('refuses invented numbers, previous-quarter quotes and drafts trying to confirm a personal view', async (t) => {
  let attack = 'number';
  const { create, verify, decide, get } = await workspace(t, async (request) => {
    const reply = await offlineObservationModel(request);
    const input = JSON.parse(request.messages[1]!.content);
    const output = JSON.parse(reply.content);
    if (attack === 'number' && input.role === 'synthesis') output.rationale = '测试利润增长 999%。';
    if (attack === 'prior' && input.role === 'challenge')
      output.findings[0].refs[0].quote = paid.requiredQuote;
    if (attack === 'edit' && input.role === 'synthesis') output.view = '已确认个人判断';
    return { content: JSON.stringify(output) };
  });
  const observation = await create(paid.question);
  for (attack of ['number', 'prior', 'edit']) {
    const bad = await verify(observation, scenario('quarter-reversed').notes);
    assert.equal(bad.status, 'failed');
    assert.equal(bad.explore?.brief, undefined);
    assert.notEqual(bad.explore?.outcome, 'draft');
    const denied = await decide(observation.id, {
      jobId: bad.id,
      decision: 'accept',
      expectedVersion: 0,
      edit: {
        view: '先调查',
        signal: {
          subject: '对象',
          basis: '范围',
          period: '下季',
          supports: '增长',
          weakens: '下降',
          ifMissing: '暂缓',
        },
        nextCheck: '2099-02-03',
        horizonMonths: 12,
      },
    });
    assert.ok([400, 409, 422].includes(denied.status));
  }
  const detail = await get<{ versions: ObservationVersion[] }>('/observations/' + observation.id);
  assert.deepEqual(detail.versions, []);
});

test('three paired disclosures keep exact evidence attached and never turn group growth or receipts into profit', async (t) => {
  const { create, verify, get, calls } = await workspace(t);
  for (const sample of observationCases.slice(0, 6)) {
    const observation = await create(sample.question);
    for (const notes of [sample.notes, [...sample.notes].reverse()]) {
      const before = calls.length;
      const job = await verify(observation, notes);
      assert.equal(job.explore?.brief?.decision, sample.expectedDecision, sample.id);
      assert.equal(calls.length - before, 4);
      const refs = selectedFacts(job),
        shownFacts = refs.map((r) => r.quote);
      assert.ok(shownFacts.includes(sample.requiredQuote));
      assert.ok(!shownFacts.some((f) => sample.forbiddenClaims.includes(f)));
      for (const claim of sample.forbiddenClaims)
        assert.ok(!JSON.stringify(job.explore?.brief).includes(claim));
      for (const ref of refs) {
        const passage = await get<unknown>(
          '/observations/' + observation.id + '/jobs/' + job.id + '/passages/' + ref.passageId
        );
        assert.ok(JSON.stringify(passage).includes(ref.quote));
      }
      assert.equal(job.counts.dataHttpRequests, 0);
    }
  }
});

test('a repost does not add support, deleting a key sentence removes it, and later material cannot leak in', async (t) => {
  const { create, verify, calls } = await workspace(t);
  const observation = await create(paid.question);
  const receipt = paid.notes[1]!;
  const repeated = await verify(observation, [receipt, { ...receipt, title: '转载' }]);
  assert.equal(selectedFacts(repeated).filter((r) => r.quote === paid.requiredQuote).length, 1);
  const cut = await verify(observation, [paid.notes[0]!]);
  assert.equal(cut.explore?.brief?.decision, 'defer');
  assert.deepEqual(cut.explore?.brief?.pro, []);
  assert.ok(!JSON.stringify(calls).includes(scenario('quarter-reversed').requiredQuote));
});

test('same evidence costs zero models, a reversal can be rejected, and only accepting a restatement appends a version', async (t) => {
  const { create, verify, get, decide, calls } = await workspace(t);
  const observation = await create(paid.question);
  const first = await verify(observation, paid.notes);
  const edit = {
    view: '暂看测试分钟，个人判断留待核验。',
    signal: first.explore!.brief!.signal,
    nextCheck: '2099-02-03',
    horizonMonths: 12,
  };
  const versions = async () =>
    (await get<{ versions: ObservationVersion[] }>('/observations/' + observation.id)).versions;
  assert.ok(
    (await decide(observation.id, { jobId: first.id, expectedVersion: 0, decision: 'accept', edit })).ok
  );
  const old = await versions();
  assert.equal(old.length, 1);
  const before = calls.length;
  const same = await verify(observation, [...scenario('quarter-same').notes].reverse(), 1);
  assert.equal(same.explore?.outcome, 'unchanged');
  assert.equal(calls.length, before);
  for (const branch of ['quarter-reversed', 'quarter-restated']) {
    const sample = scenario(branch);
    const next = await verify(observation, sample.notes, 1);
    assert.equal(next.explore?.brief?.decision, 'defer');
    const facts = selectedFacts(next).map((r) => r.quote);
    assert.ok(facts.includes(sample.requiredQuote));
    assert.ok(!facts.includes(paid.requiredQuote));
    const prompts = calls.slice(-4);
    assert.ok(prompts.slice(0, 3).every((p) => !JSON.stringify(p).includes(edit.view)));
    assert.ok(JSON.stringify(prompts[3]).includes(edit.view));
    if (branch === 'quarter-reversed') {
      assert.ok(
        (await decide(observation.id, { jobId: next.id, expectedVersion: 1, decision: 'reject' })).ok
      );
      assert.deepEqual(await versions(), old);
    } else {
      assert.ok(
        (
          await decide(observation.id, {
            jobId: next.id,
            expectedVersion: 1,
            decision: 'accept',
            edit: { ...edit, view: '先核对重列后的计费范围。' },
          })
        ).ok
      );
      const current = await versions();
      assert.equal(current.length, 2);
      assert.deepEqual(current[0], old[0]);
    }
  }
});

test('offline pilot checks the same frozen inputs for both arms and keeps identity and cost out of public pairs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'observation-pilot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected external request');
  });
  const dir = await runPilot({ mode: 'offline', root });
  const pairs = await readdir(join(dir, 'pairs'));
  assert.equal(pairs.length, 6);
  const mapping = JSON.parse(await readFile(join(dir, 'private', 'key.json'), 'utf8'));
  for (const file of pairs) {
    const publicText = await readFile(join(dir, 'pairs', file), 'utf8');
    assert.match(publicText, /左侧/);
    assert.match(publicText, /右侧/);
    assert.doesNotMatch(
      publicText,
      /industry|business|challenge|synthesis|single|roles|分工|单次|反方|模型调用|Tokens|elapsedMs/i
    );
    const { left, right } = mapping[file];
    assert.notEqual(left.method, right.method);
    assert.deepEqual(left.passageHashes, right.passageHashes);
    assert.ok(left.passageHashes.length);
    assert.deepEqual([left.counts.modelRequests, right.counts.modelRequests].sort(), [1, 4]);
    assert.equal(left.counts.dataHttpRequests + right.counts.dataHttpRequests, 0);
  }
  assert.equal(network.mock.callCount(), 0);
});
test('negating a payment keeps the negative wording visible and reverses the positive path', async (t) => {
  const { create, verify } = await workspace(t);
  const item = await create(paid.question);
  const text = '本季同一团队未实际付费。';
  const result = await verify(item, [{ title: '客户结算', text }]);
  assert.equal(result.explore?.brief?.decision, 'defer');
  assert.deepEqual(result.explore?.brief?.pro, []);
  assert.ok(selectedFacts(result).some((r) => r.quote === text));
});
