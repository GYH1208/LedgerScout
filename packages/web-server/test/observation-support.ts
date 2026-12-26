import assert from 'node:assert/strict';
import type test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RequestModel } from '@ledgerscout/agent-runtime';
import { cfg, done, post, start } from './support.js';
export const root = '/api/equity/discovery';
export const frame = {
  focus: '查同一客户的账单',
  alternative: '赠额可能覆盖',
  rationale: '先查付款是否增加',
  signal: {
    subject: '开发团队',
    basis: '同一套餐',
    period: '下一季',
    supports: '有额外付款',
    weakens: '赠额覆盖',
    ifMissing: '待定',
  },
  gaps: ['需要客户账单'],
  suggestedQueries: { buyer: '团队 用量上限', seller: '工具商 收费' },
};
export async function observationServer(
  t: test.TestContext,
  request?: RequestModel,
  prepare?: (dir: string) => Promise<void>
) {
  const dir = mkdtempSync(join(tmpdir(), 'observation-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (prepare) await prepare(dir);
  const options = {
    request,
    modelConfig: () => ({ ...cfg(dir), key: '' }),
    fetch: async () => {
      throw Error('unexpected external request');
    },
  };
  let server = await start(dir, undefined, options);
  t.after(async () => {
    await server.close();
  });
  async function get(path: string, status = 200) {
    const r = await fetch(server.base + root + path);
    assert.equal(r.status, status, path);
    return (await r.json()) as any;
  }
  async function send(path: string, body: unknown, status = 202) {
    const r = await post(server.base, root + path, body),
      value = (await r.json()) as any;
    assert.equal(r.status, status, path + ' ' + JSON.stringify(value));
    return value;
  }
  async function create(question = '一个人指挥多个 AI，谁可能多收钱？') {
    const o = await send('/observations', { question }, 201);
    return '/observations/' + o.id;
  }
  async function run(path: string, body: unknown) {
    const { jobId } = await send(path + '/run', body);
    await done(server.base);
    return (await get(path)).jobs.find((j: any) => j.id === jobId);
  }
  return {
    dir,
    get,
    send,
    create,
    run,
    restart: async () => {
      await server.close();
      server = await start(dir, undefined, options);
    },
  };
}
