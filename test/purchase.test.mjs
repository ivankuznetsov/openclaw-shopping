import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, runCli, runSqliteChild } from './helpers.mjs';

export const NOW='2026-11-14T12:00:00.000Z';
export function session() {
  const db=path.join(makeTempDir(),'purchase.sqlite3');
  const call=(args,now=NOW)=>runCli(args,{db,env:{OPENCLAW_SHOPPING_NOW:now}});
  const ok=(args,now)=>{const r=call(args,now);assert.equal(r.status,0,r.stdout);return r.json.data;};
  const seed=(title='Coat',extra=[])=>{
    const item=ok(['item','add',title,...extra]).item;
    const candidate=ok(['candidate','add',title,'--seller','fixture.example','--link',`https://fixture.example/${title}`,'--variant','M','--condition','new','--availability','in_stock','--price-amount','20','--price-currency','GBP','--checked-at',NOW,'--evidence','catalog']).candidate;
    ok(['decision','add',title,'--candidate',candidate.id,'--decision','accepted']);
    return {item,candidate};
  };
  const prepare=(title,candidate,extra=[])=>ok(['purchase','prepare',title,'--candidate',candidate.id,'--shop','fixture.example','--product-id','product-1','--variant-id','variant-1','--checked-at',NOW,'--price-minor','2000','--currency','GBP','--country','GB',...extra]).attempt;
  return {db,call,ok,seed,prepare};
}

test('reserve an accepted candidate before attaching an exact checkout; one open slot per item',()=>{
  const s=session(), {candidate}=s.seed();
  const a=s.prepare('Coat',candidate);
  assert.equal(a.state,'prepared'); assert.equal(a.checkout_id,null);
  assert.match(a.create_idempotency_key,/^[a-f0-9-]{36}$/);
  assert.equal(a.delivery,null);
  assert.equal(a.lines[0].observation_id,candidate.current_observation_id);
  const refused=s.call(['purchase','prepare','Coat','--candidate',candidate.id,'--shop','fixture.example','--product-id','p','--variant-id','v','--checked-at',NOW,'--price-minor','2000','--currency','GBP','--country','GB']);
  assert.equal(refused.json.error.code,'invalid_transition'); assert.ok(refused.stdout.includes(a.id));
  const url='https://fixture.example/checkout?access_token=opaque&x=1';
  const attached=s.ok(['purchase','update',a.id,'--checkout-id','checkout-exact','--continue-url',url,'--total-minor','2300']).attempt;
  assert.equal(attached.continue_url,url);assert.equal(attached.total.amount_minor,2300);
  assert.equal(s.call(['purchase','update',a.id,'--checkout-id','other']).json.error.code,'invalid_transition');
  assert.equal(s.call(['purchase','update',a.id]).status,2);
  s.ok(['purchase','note',a.id,'--note','Waiting for user']);
  assert.equal(s.ok(['purchase','show',a.id]).attempt.events.length,3);
  s.ok(['purchase','abandon',a.id,'--reason','User stopped']);
  assert.equal(s.ok(['purchase','list','Coat']).attempts[0].state,'abandoned');
  assert.equal(s.call(['purchase','abandon',a.id,'--reason','again']).json.error.code,'invalid_transition');
});

test('prepare refuses unaccepted, stale, unsupported, cross-item, archived and over-budget baselines atomically',()=>{
  const s=session(), {candidate}=s.seed('Coat',['--budget-amount','19','--budget-currency','GBP','--budget-kind','firm_max']);
  assert.throws(()=>s.prepare('Coat',candidate),/firm maximum/);
  s.ok(['item','edit','Coat','--clear-budget']);
  s.ok(['purchase','preflight','Coat','--candidate',candidate.id,'--status','unsupported','--reason','No ready path; use merchant link','--checked-at',NOW]);
  assert.throws(()=>s.prepare('Coat',candidate),/No ready path/);
  s.ok(['purchase','preflight','Coat','--candidate',candidate.id,'--status','supported','--checked-at',NOW]);
  s.ok(['candidate','add','Coat','--seller','fixture.example','--link','https://fixture.example/Coat','--variant','M','--condition','new','--availability','in_stock','--price-amount','21','--price-currency','GBP','--checked-at',NOW,'--evidence','catalog']);
  assert.throws(()=>s.prepare('Coat',candidate),/baseline/);
  assert.equal(s.ok(['purchase','list','Coat']).attempts.length,0);
});

test('multi-line preparation locks every member and failed validation inserts no rows',()=>{
  const s=session(), a=s.seed('Coat'), b=s.seed('Hat');
  const line={item_ref:'Hat',candidate_ref:b.candidate.id,product_id:'product-2',variant_id:'variant-2',selected_options:[{name:'Colour',label:'Blue'}],quantity:2,checked_at:NOW,price_minor:2000,currency:'GBP'};
  const attempt=s.prepare('Coat',a.candidate,['--quantity','2','--line',JSON.stringify(line)]);
  assert.equal(attempt.lines.length,2);assert.equal(attempt.lines[1].quantity,2);
  assert.throws(()=>s.prepare('Hat',b.candidate),/open attempt/);
  s.ok(['purchase','fail',attempt.id,'--reason','No purchase was sent']);
  s.ok(['decision','add','Hat','--candidate',b.candidate.id,'--decision','rejected','--reason','Changed mind']);
  assert.throws(()=>s.prepare('Coat',a.candidate,['--line',JSON.stringify(line)]),/chosen candidate/);
  assert.equal(s.ok(['purchase','list','Coat']).attempts.length,1);
  assert.equal(s.ok(['purchase','list','Hat']).attempts.length,1);
  const illicit={...line,instrument:{credential:'never'}};
  assert.throws(()=>s.prepare('Coat',a.candidate,['--line',JSON.stringify(illicit)]),/unsupported field/);
});
