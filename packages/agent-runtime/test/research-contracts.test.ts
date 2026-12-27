import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTask } from '../src/research/contracts.js';
import { defaultLimits } from '../src/runtime.js';
import { loadModelConfig, loadRuntimeConfig } from '../src/model.js';
import { dispatchTask } from '../src/dispatch.js';

test('research task validation rejects unknown versions and absent grants', () => {
  assert.throws(() => validateTask({version:2}), /task|version/i);
  assert.throws(() => validateTask({version:1,goal:'摘要'}), /task|resource/i);
});
test('model configuration works without Ethereum credentials and keeps legacy loader', () => {
  const config=loadModelConfig({DEEPSEEK_API_KEY:'offline-key',DEEPSEEK_MODEL:'deepseek-flash'});
  assert.equal(config.key,'offline-key'); assert.equal('chain' in config,false);
  assert.ok(loadRuntimeConfig({DEEPSEEK_API_KEY:'offline-key'}).chain);
  assert.throws(()=>loadModelConfig({DEEPSEEK_MODEL:'unknown'}));
});
test('dispatch calls only the selected runtime and rejects unknown modes', async () => {
  let research=0,ethereum=0;
  const runners={research:async()=>{research++;return 'research';},ethereum:async()=>{ethereum++;return 'ethereum';}};
  assert.equal(await dispatchTask('ethereum',runners),'ethereum');
  assert.equal(research,0);assert.equal(ethereum,1);
  await assert.rejects(dispatchTask('bad' as any,runners));
  assert.equal(research,0);assert.equal(ethereum,1);
});
test('existing defaults remain the shared bounded research policy', () => {
 assert.deepEqual([defaultLimits.maxModelRequests,defaultLimits.modelTimeoutMs,defaultLimits.runTimeoutMs,defaultLimits.maxToolCalls,defaultLimits.maxHttpRequests],[15,150000,300000,12,32]);
});
