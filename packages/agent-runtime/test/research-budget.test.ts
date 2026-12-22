import test from 'node:test';import assert from 'node:assert/strict';
import { BudgetController } from '../src/research/budget.js';import {defaultLimits} from '../src/limits.js';
test('budget preserves spent reservations and reserves the last model call for finalization',()=>{
 const budget=new BudgetController({...defaultLimits,maxModelRequests:3},{models:2,tools:1,http:0,elapsedMs:100,reservedMs:35000});
 assert.equal(budget.mustFinalize(),true);assert.ok(budget.snapshot().elapsedMs>=35100);
 budget.reserve('models');assert.equal(budget.snapshot().models,3);assert.throws(()=>budget.reserve('models'));
});
test('tool and HTTP attempts cannot exceed their own ceilings',()=>{const b=new BudgetController({...defaultLimits,maxToolCalls:1,maxHttpRequests:1});b.reserve('tools');assert.throws(()=>b.reserve('tools'));b.reserve('http');assert.throws(()=>b.reserve('http'));assert.equal(b.mustFinalize(),true);});
