import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, runCli } from '../helpers.mjs';
export const NOW='2026-11-14T12:00:00.000Z';
export function session(existingDb,{now=NOW,checkedAt=NOW}={}) {
  const db=existingDb??path.join(makeTempDir(),'purchase.sqlite3');
  const call=(args,at=now)=>runCli(args,{db,env:{OPENCLAW_SHOPPING_NOW:at??undefined}});
  const ok=(args,now)=>{const r=call(args,now);assert.equal(r.status,0,r.stdout);return r.json.data;};
  const seed=(title='Coat',extra=[])=>{
    const item=ok(['item','add',title,...extra]).item;
    const candidate=ok(['candidate','add',title,'--seller','fixture.example','--link',`https://fixture.example/${title}`,'--variant','M','--condition','new','--availability','in_stock','--price-amount','20','--price-currency','GBP','--checked-at',checkedAt,'--evidence','catalog']).candidate;
    ok(['decision','add',title,'--candidate',candidate.id,'--decision','accepted']);
    return {item,candidate};
  };
  const prepare=(title,candidate,extra=[])=>ok(['purchase','prepare',title,'--candidate',candidate.id,'--shop','fixture.example','--product-id','product-1','--variant-id','variant-1','--checked-at',checkedAt,'--price-minor','2000','--currency','GBP','--country','GB',...extra]).attempt;
  return {db,call,ok,seed,prepare};
}

export function ready(s,title='Coat',extra=[]) {
  const {candidate}=s.seed(title,extra),a=s.prepare(title,candidate);
  return s.ok(['purchase','update',a.id,'--checkout-id',`checkout-${title}`,'--provider-status','ready_for_complete','--total-minor','2000','--price-minor','2000','--delivery-minor','0','--address-id','saved-home','--address-label','Home','--private-terms-digest','a'.repeat(64),'--line-update',JSON.stringify({id:a.lines[0].id,shop_line_id:`line-${title}`,checkout_unit_minor:2000,checkout_line_minor:2000})]).attempt;
}
export function approve(s,a,extra=[]) {return s.ok(['purchase','approve',a.id,'--utterance','Buy this coat now for GBP 20 using my selected card','--instrument-brand','Visa','--instrument-last-digits','1234',...extra]).attempt;}
export function begin(s,a,now=NOW) {return s.call(['purchase','begin-completion',a.id,'--checkout-id',a.checkout_id,'--provider-status','ready_for_complete','--terms-digest',a.approval.terms_digest],now);}

