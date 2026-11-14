import assert from 'node:assert/strict';
import { runCli } from '../helpers.mjs';
import { NOW,session,ready,approve,begin } from './purchase-session.mjs';
export function seedPurchaseExamples(db) {
  const env={OPENCLAW_SHOPPING_NOW:NOW,OPENCLAW_SHOPPING_ID_SEED:'purchase-doc-item'};
  let r=runCli(['item','add','Demo coat'],{db,env});assert.equal(r.status,0,r.stdout);
  r=runCli(['candidate','add','Demo coat','--seller','fixture.example','--link','https://fixture.example/demo','--variant','M','--condition','new','--availability','in_stock','--price-amount','20','--price-currency','GBP','--checked-at',NOW,'--evidence','catalog'],{db,env:{...env,OPENCLAW_SHOPPING_ID_SEED:'purchase-doc-candidate'}});assert.equal(r.status,0,r.stdout);
  assert.equal(r.json.data.candidate.id,'01M7CYVGG052QQG6ZZ2GWZXRC7');
  const s=session(db);
  for(const title of ['Demo uncertain','Demo confirmed','Demo declined']) {const a=approve(s,ready(s,title));assert.equal(begin(s,a).status,0);}
  s.ok(['purchase','mark-unresolved','Demo uncertain','--reason','Synthetic lost response']);
  for(const title of ['Demo expired','Demo abandoned'])ready(s,title);
}
export function purchaseExampleEnv(args) {
  return {OPENCLAW_SHOPPING_NOW:NOW,...(args[0]==='purchase'&&args[1]==='prepare'?{OPENCLAW_SHOPPING_ID_SEED:'purchase-doc-prepare'}:{})};
}
