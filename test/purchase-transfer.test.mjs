import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCli, runSqliteChild, makeTempDir } from './helpers.mjs';
import { NOW,session,ready,approve,begin } from './support/purchase-session.mjs';

test('all purchase states, exact links, approval expiry and manual references survive export/delete/import',()=>{
  const s=session();
  for(const state of ['prepared','approved','completion_attempted','unresolved','confirmed','failed','expired','abandoned','warned']) {
    let a=ready(s,state);
    s.ok(['purchase','update',a.id,'--continue-url',`https://fixture.example/checkout?token=${state}&exact=1`]);
    if(['approved','completion_attempted','unresolved','confirmed','warned'].includes(state)) a=approve(s,a);
    if(['completion_attempted','unresolved','confirmed','warned'].includes(state)) assert.equal(begin(s,a).status,0);
    if(['unresolved','warned'].includes(state)) s.ok(['purchase','mark-unresolved',a.id,'--reason','Lost response']);
    if(state==='confirmed') s.ok(['purchase','confirm',a.id,'--provider-status','completed','--checkout-id',a.checkout_id,'--source','complete','--order-id','123-1234567-1234567','--permalink-url','https://fixture.example/orders?token=exact','--paid-total-minor','2000','--currency','GBP']);
    if(['failed','expired','abandoned'].includes(state)) s.ok(['purchase',state==='failed'?'fail':state==='expired'?'expire':'abandon',a.id,'--reason','Closed before send']);
    if(state==='warned') s.ok(['purchase','close-unresolved',a.id,'--reason','User closes','--utterance','I accept the duplicate risk after warning','--accept-duplicate-risk']);
  }
  s.seed('manual');s.ok(['item','purchase','manual','--order-ref','9876543210987654']);
  const doc=s.ok(['export']);assert.equal(doc.data.purchase_attempts.length,9);
  assert.equal(Object.hasOwn(doc.data.purchase_attempts[0].lines[0],'open'),false);
  const out=path.join(makeTempDir(),'export.json');
  const old=process.umask(0);try{s.ok(['export','--out',out]);}finally{process.umask(old);}
  assert.equal(fs.statSync(out).mode&0o777,0o600);
  s.ok(['delete-all','--confirm-delete-all']);s.ok(['import',out]);
  const again=s.ok(['export']);assert.deepEqual(again.data,doc.data);
  assert.equal(s.ok(['item','show','manual']).item.purchase.order_ref,'9876543210987654');
  const attempted=s.ok(['purchase','list','completion_attempted']).attempts[0];
  assert.equal(s.call(['item','purchase','completion_attempted']).status,5);
  assert.equal(s.call(['item','remove','unresolved']).status,5);
  const approved=s.ok(['purchase','list','approved']).attempts[0];
  assert.equal(begin(s,{...approved,approval:approved.approval},'2026-11-14T12:15:00.000Z').status,5);
  const info=s.ok(['info']);assert.equal(info.counts.purchase_attempts,9);assert.equal(info.purchase_states.unresolved,1);
  const resume=s.ok(['item','resume','unresolved']);assert.equal(resume.purchase.open_attempt.warning,'not confirmed, outcome unknown; do not buy again until checked');
  assert.equal(resume.purchase.buy_suggestion_allowed,false);
});

test('purchase import rejects ownership, open-slot, digest, order proof, unsafe and uncertainty tampering atomically',()=>{
  const s=session(),a=approve(s,ready(s));const base=s.ok(['export']);
  const cases=[
    d=>d.data.purchase_attempts[0].lines[0].candidate_id='01ARZ3NDEKTSV4RRFFQ69G5FA9',
    d=>d.data.purchase_attempts[0].approvals[0].terms_digest='b'.repeat(64),
    d=>d.data.purchase_attempts[0].checkout_id='wrong',
    d=>d.data.purchase_attempts[0].lines[0].quantity=2,
    d=>d.data.purchase_attempts[0].lines[0].instrument={credential:'private-sentinel'},
    d=>d.data.purchase_attempts[0].events[0].note='token=private-sentinel',
    d=>{const copy=structuredClone(d.data.purchase_attempts[0]);copy.id='01ARZ3NDEKTSV4RRFFQ69G5FA8';d.data.purchase_attempts.push(copy);},
    d=>{d.data.purchase_attempts[0].state='confirmed';d.data.items[0].status='purchased';},
  ];
  for(const edit of cases){
    const doc=structuredClone(base);edit(doc);
    const db=path.join(makeTempDir(),'target.sqlite3');
    const r=runCli(['import','-'],{db,input:JSON.stringify(doc)});
    assert.equal(r.status,2,r.stdout);assert.ok(!r.stdout.includes('private-sentinel'));
    assert.equal(runCli(['info'],{db}).json.data.counts.items,0);
  }
  assert.equal(begin(s,a).status,0);s.ok(['purchase','mark-unresolved',a.id,'--reason','Unknown']);
  const unresolved=s.ok(['export']);unresolved.data.purchase_attempts[0].lines[0].open=0;
  const target=session();const imported=runCli(['import','-'],{db:target.db,input:JSON.stringify(unresolved)});assert.equal(imported.status,0,imported.stdout);assert.equal(target.call(['item','purchase','Coat']).status,5);
});

test('confirmed group round-trips with historical candidate ownership and exact legacy/manual references',()=>{
  const s=session(),one=s.seed('Coat'),two=s.seed('Hat');
  const a=s.prepare('Coat',one.candidate,['--line',JSON.stringify({item_ref:'Hat',candidate_ref:two.candidate.id,product_id:'p2',variant_id:'v2',quantity:2,checked_at:NOW,price_minor:2000,currency:'GBP',selected_options:[]})]);
  s.ok(['purchase','update',a.id,'--checkout-id','group','--provider-status','ready_for_complete','--total-minor','6000','--address-id','home','--private-terms-digest','a'.repeat(64),...a.lines.flatMap((l,i)=>['--line-update',JSON.stringify({id:l.id,shop_line_id:`line-${i}`,checkout_unit_minor:2000,checkout_line_minor:i?4000:2000})])]);
  const approved=approve(s,{...a,checkout_id:'group'});assert.equal(begin(s,approved).status,0);
  s.ok(['purchase','confirm',a.id,'--checkout-id','group','--provider-status','completed','--order-id','123-1234567-1234567','--source','complete','--paid-total-minor','6000','--currency','GBP']);
  s.ok(['decision','add','Coat','--candidate',one.candidate.id,'--decision','rejected','--reason','Historical choice no longer preferred']);
  const base=s.ok(['export']);const target=session();
  assert.equal(runCli(['import','-'],{db:target.db,input:JSON.stringify(base)}).status,0);
  assert.deepEqual(target.ok(['export']).data,base.data);
  const missing=structuredClone(base);missing.data.order_references.pop();
  assert.equal(runCli(['import','-'],{db:path.join(makeTempDir(),'missing.sqlite3'),input:JSON.stringify(missing)}).status,2);
  // Removing a terminal member retains an exportable shared checkout history.
  target.ok(['item','remove','Coat']);assert.equal(target.ok(['export']).data.purchase_attempts[0].lines.length,1);
  const old=session();old.seed('Legacy');const legacy=old.ok(['export']);legacy.schema_version=3;delete legacy.data.purchase_attempts;
  for(const c of legacy.data.candidate_offers)for(const k of ['current_observation_id','purchase_flow_status','purchase_flow_reason','purchase_flow_checked_at'])delete c[k];
  legacy.data.order_references=[{id:'01ARZ3NDEKTSV4RRFFQ69G5FA9',item_id:legacy.data.items[0].id,provider:'manual',order_ref:'123-1234567-1234567',placed_at:'Sat, 14 Nov 2026 12:00:00 GMT',created_at:NOW,updated_at:NOW}];
  const migrated=session();const result=runCli(['import','-'],{db:migrated.db,input:JSON.stringify(legacy)});assert.equal(result.status,0,result.stdout);
  assert.equal(migrated.ok(['export']).data.order_references[0].order_ref,'123-1234567-1234567');
  assert.equal(migrated.ok(['export']).data.order_references[0].placed_at,'Sat, 14 Nov 2026 12:00:00 GMT');
});

test('malformed child shapes and a late insertion failure never leave a partial import',()=>{
  const s=session();approve(s,ready(s));const base=s.ok(['export']);
  for(const edit of [d=>d.data.purchase_attempts[0].events=[null],d=>d.data.purchase_attempts[0].events={},d=>d.data.purchase_attempts[0].lines=[null],d=>d.data.purchase_attempts[0].approvals=[null]]){
    const doc=structuredClone(base);edit(doc);const target=session();
    const r=runCli(['import','-'],{db:target.db,input:JSON.stringify(doc)});assert.equal(r.status,2,r.stdout);assert.equal(target.ok(['info']).counts.items,0);
  }
  const target=session();target.ok(['info']);
  assert.equal(runSqliteChild('exec',{db:target.db,sql:"CREATE TRIGGER reject_purchase BEFORE INSERT ON purchase_attempts BEGIN SELECT RAISE(ABORT,'injected failure'); END"}).json.ok,true);
  const result=runCli(['import','-'],{db:target.db,input:JSON.stringify(base)});assert.equal(result.status,2,result.stdout);assert.equal(target.ok(['info']).counts.items,0);
});
