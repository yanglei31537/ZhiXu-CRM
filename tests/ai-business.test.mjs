import '../scripts/validation-typescript-loader.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
const { parseAiIntent, availableAiCapabilities } = await import('../lib/ai-assistant-registry.ts');
const { createAiAssistantGraph } = await import('../lib/ai-assistant-graph.ts');
const { prepareAiBusinessDraft } = await import('../lib/ai-business-service.ts');
test('write capability only prepares a draft and never reaches a posting or query tool', async () => {
  let preparations = 0;
  const graph = createAiAssistantGraph({ understand: async () => ({ capability:'warehouse.ship',query:'SO-1',fields:{ lines:[{product:'A102',quantity:'3',batchNumber:'B1'}] } }), authorize:async()=>{}, execute:async()=>{throw new Error('query must not run');},prepare:async intent=>{ preparations++;return prepareAiBusinessDraft(intent); } });
  const result = (await graph.invoke({ input:{text:'发货',module:'warehouse',capability:null,pending:null,history:[]} })).result;
  assert.equal(result.draft.status,'draft'); assert.equal(result.draft.revision,1); assert.equal(result.draft.orderId,undefined);assert.equal(preparations,1);
});
test('an empty explicitly selected write capability works without a model', async () => {
  const graph = createAiAssistantGraph({ understand:async()=>{throw new Error('offline');},authorize:async()=>{},execute:async()=>{throw new Error('query');},prepare:async intent=>prepareAiBusinessDraft(intent) });
  const result = (await graph.invoke({input:{text:'',module:'dashboard',capability:'customers.create',pending:null,history:[]}})).result;
  assert.equal(result.mode,'direct'); assert.deepEqual(result.draft.fields,{});
});
test('models cannot inject IDs, approval, SQL, unbounded fields or arbitrary operations into a draft',()=>{
  for (const fields of [{companyId:99},{orderId:1},{approved:true},{sql:'DELETE'}, {name:'a'.repeat(201)}, {lines:[{product:'a',quantity:'1',productId:99}]}]) {
    assert.throws(()=>parseAiIntent({capability:'warehouse.ship',query:'SO-1',fields}));
  }
  assert.throws(()=>parseAiIntent({capability:'inventory.search',query:'A102',fields:{}}));
});
test('warehouse role discovers only quantity-safe business capabilities',()=>{
  assert.deepEqual(availableAiCapabilities(['company.read','warehouse.read','warehouse.write']).map(item=>item.id).sort(),['warehouse.receive','warehouse.ship']);
});
