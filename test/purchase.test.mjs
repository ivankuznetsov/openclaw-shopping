import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO, runSqliteChild } from './helpers.mjs';
import { NOW, session, ready, approve, begin } from './support/purchase-session.mjs';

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

test('approval binds complete terms, expires at exactly 15 minutes and is voided by identical updates',()=>{
  const s=session(),a=ready(s);
  const approved=approve(s,a);
  assert.equal(approved.state,'approved');
  assert.equal(s.call(['purchase','approve',a.id,'--utterance','buy','--instrument-description','Chosen card']).json.error.code,'invalid_transition');
  assert.equal(begin(s,approved,'2026-11-14T11:59:59.000Z').status,5);
  assert.equal(begin(s,approved,'2026-11-14T12:15:00.000Z').status,5);
  assert.equal(s.ok(['purchase','show',a.id]).attempt.state,'approved');
  const updated=s.ok(['purchase','update',a.id,'--total-minor','2000']).attempt;
  assert.equal(updated.state,'prepared');assert.equal(updated.approvals[0].void_reason,'checkout update');
  const again=approve(s,updated);
  assert.equal(begin(s,again,'2026-11-14T12:14:59.000Z').status,0);
  assert.equal(begin(s,again).status,5);
});

test('uncertain completion stays locked across processes until confirming requested get or warned closure',()=>{
  const s=session(),a=approve(s,ready(s));
  assert.equal(begin(s,a).status,0);
  for (const args of [['purchase','fail',a.id,'--reason','Read said expired'],['purchase','expire',a.id,'--reason','Read said expired'],['item','purchase','Coat'],['item','remove','Coat']]) assert.equal(s.call(args).status,5);
  s.ok(['purchase','mark-unresolved',a.id,'--reason','Lost response']);
  assert.equal(s.ok(['purchase','show',a.id]).attempt.warning,'not confirmed, outcome unknown; do not buy again until checked');
  for (const action of ['abandon','expire','fail']) assert.equal(s.call(['purchase',action,a.id,'--reason','stop']).status,5);
  const confirm=['purchase','confirm',a.id,'--checkout-id',a.checkout_id,'--provider-status','completed','--order-id','123-1234567-1234567','--source','get','--user-requested'];
  assert.equal(s.call(confirm).status,5);
  s.ok(['purchase','note',a.id,'--note','User asked to check; checkout completed with order','--checked-at',NOW,'--provider-status','completed','--user-requested']);
  const confirmed=s.ok([...confirm,'--paid-total-minor','2000','--currency','GBP','--permalink-url','https://fixture.example/order?token=private']).attempt;
  assert.equal(confirmed.state,'confirmed');assert.equal(confirmed.order_references[0].order_ref,'123-1234567-1234567');
  assert.equal(s.ok(['item','show','Coat']).item.status,'purchased');
  s.ok(['item','archive','Coat']);
  assert.equal(s.call(['item','reopen','Coat']).status,5);
  assert.equal(s.call(['item','purchase','Coat']).status,5);
  assert.equal(s.call(confirm).status,5);
});

test('only synchronous complete refusal releases attempted locks; warned closure preserves uncertainty',()=>{
  for (const category of ['complete_declined','complete_validation_refused','complete_expired']) {
    const s=session(),a=approve(s,ready(s)); assert.equal(begin(s,a).status,0);
    const action=category==='complete_expired'?'expire':'fail';
    assert.equal(s.call(['purchase',action,a.id,'--reason','Refused','--evidence-category',category]).status,2);
    const closed=s.ok(['purchase',action,a.id,'--reason','Synchronous complete call refusal','--evidence-category',category,'--provider-error-code','fixture_refusal']).attempt;
    assert.equal(closed.state,action==='fail'?'failed':'expired');assert.equal(closed.lines[0].open,false);
  }
  const s=session(),a=approve(s,ready(s));assert.equal(begin(s,a).status,0);
  s.ok(['purchase','mark-unresolved',a.id,'--reason','Unknown']);
  assert.equal(s.call(['purchase','close-unresolved',a.id,'--reason','User stops','--utterance','Stop waiting']).status,8);
  const closed=s.ok(['purchase','close-unresolved',a.id,'--reason','User closes after warning','--utterance','I accept the duplicate charge risk and want to close this attempt','--accept-duplicate-risk']).attempt;
  assert.equal(closed.was_unresolved,true);assert.equal(closed.events.at(-1).accept_duplicate_risk,1);
  const manual=s.ok(['item','purchase','Coat','--order-ref','123-1234567-1234567']).item;
  assert.equal(manual.purchase.order_ref,'123-1234567-1234567');
});

test('each safe checkout change voids approval; fresh mismatches refuse without mutation',()=>{
  const s=session();let a=approve(s,ready(s));
  for (const args of [['--total-minor','2001'],['--delivery-option-id','express'],['--delivery-date','2026-11-20'],['--address-id','other-home'],['--private-terms-digest','b'.repeat(64)],['--line-update',JSON.stringify({id:a.lines[0].id,quantity:2})]]) {
    const next=s.ok(['purchase','update',a.id,...args]).attempt;
    assert.equal(next.state,'prepared');assert.ok(next.approvals.at(-1).voided_at);
    a=approve(s,next);
  }
  for(const args of [['--checkout-id','wrong','--provider-status','ready_for_complete','--terms-digest',a.approval.terms_digest],['--checkout-id',a.checkout_id,'--provider-status','incomplete','--terms-digest',a.approval.terms_digest],['--checkout-id',a.checkout_id,'--provider-status','ready_for_complete','--terms-digest','c'.repeat(64)]]) {
    const before=s.ok(['purchase','show',a.id]).attempt;
    assert.equal(s.call(['purchase','begin-completion',a.id,...args]).status,5);
    assert.deepEqual(s.ok(['purchase','show',a.id]).attempt,before);
  }
  s.ok(['purchase','void-approval',a.id,'--reason','Instrument selection changed']);
  const changed=s.ok(['purchase','approve',a.id,'--utterance','Buy with the newly selected card','--instrument-description','Selected second card']).attempt;
  assert.notEqual(changed.approval.terms_digest,a.approval.terms_digest);
});

test('firm maximum has no override; currency mismatch needs a newly bound acknowledgement',()=>{
  const s=session(),a=ready(s,'Coat',['--budget-amount','25','--budget-currency','GBP','--budget-kind','firm_max']);
  s.ok(['purchase','update',a.id,'--total-minor','2600']);
  assert.throws(()=>approve(s,a,['--acknowledge-currency-mismatch']),/firm maximum/);
  s.ok(['purchase','update',a.id,'--currency','EUR','--total-minor','2000']);
  assert.throws(()=>approve(s,a),/currency mismatch/);
  const approved=approve(s,a,['--acknowledge-currency-mismatch']);
  assert.equal(begin(s,approved).status,0);
});

test('terminal attempts refuse all exits while notes remain appendable; local manual handoff closes group only',()=>{
  for(const state of ['failed','expired','abandoned','confirmed']) {
    const s=session();let a=ready(s);
    if(state==='confirmed'){a=approve(s,a);assert.equal(begin(s,a).status,0);s.ok(['purchase','confirm',a.id,'--checkout-id',a.checkout_id,'--provider-status','completed','--order-id','9876543210987654','--source','complete']);}
    else s.ok(['purchase',state==='failed'?'fail':state==='expired'?'expire':'abandon',a.id,'--reason','User ended attempt']);
    for(const args of [['update','--total-minor','1'],['approve','--utterance','buy','--instrument-description','Selected card'],['void-approval','--reason','again'],['begin-completion','--checkout-id',a.checkout_id,'--provider-status','ready_for_complete','--terms-digest','a'.repeat(64)],['mark-unresolved','--reason','again'],['confirm','--checkout-id',a.checkout_id,'--provider-status','completed','--order-id','o','--source','complete'],['abandon','--reason','again'],['fail','--reason','again'],['expire','--reason','again'],['close-unresolved','--reason','again','--utterance','Close','--accept-duplicate-risk']]) {
      const before=s.ok(['purchase','show',a.id]);
      const r=s.call(['purchase',args[0],a.id,...args.slice(1)]);
      assert.equal(r.status,5,`${state} ${args[0]}`);assert.equal(r.json.error.code,'invalid_transition');
      assert.deepEqual(s.ok(['purchase','show',a.id]),before);
    }
    s.ok(['purchase','note',a.id,'--note','Historical note']);
  }
  const s=session(),one=s.seed('Coat'),two=s.seed('Hat');
  const a=s.prepare('Coat',one.candidate,['--mode','handoff','--line',JSON.stringify({item_ref:'Hat',candidate_ref:two.candidate.id,product_id:'p2',variant_id:'v2',quantity:1,checked_at:NOW,price_minor:2000,currency:'GBP',selected_options:[]})]);
  assert.throws(()=>approve(s,a),/fresh ready/);
  s.ok(['item','purchase','Coat','--order-ref','123-1234567-1234567']);
  assert.equal(s.ok(['purchase','show',a.id]).attempt.state,'abandoned');
  assert.equal(s.ok(['item','show','Hat']).item.status,'active');
  s.ok(['item','reopen','Coat']);assert.equal(s.ok(['item','show','Coat']).item.purchase,null);
});

test('confirmed multi-line checkout atomically purchases every member and stops active/paused watch queues',()=>{
  const s=session(),one=s.seed('Coat',['--kind','specific','--model','M','--variant','M']),two=s.seed('Hat',['--kind','specific','--model','M','--variant','M']);
  const watches=[];
  for(const title of ['Coat','Hat']) {
    const w=s.ok(['watch','add',title,'--target-amount','30','--target-currency','GBP','--source','catalog']).watch;
    const doc={format:'openclaw-shopping-check',format_version:1,sources:[{source:'catalog',outcome:'ok',offers:[{seller:'fixture.example',link:'https://fixture.example/x',model:'M',variant:'M',condition:'new',availability:'in_stock',price_amount:'20.00',price_currency:'GBP',delivery_amount:null,total_amount:null}]}]};
    s.ok(['watch','record-check',w.id,'--input-json',JSON.stringify(doc)]);watches.push(w);
  }
  s.ok(['watch','pause',watches[1].id]);
  // A queued failing notice is also invalidated in the same transaction.
  const n=runSqliteChild('query',{db:s.db,sql:'SELECT * FROM watch_notifications LIMIT 1'}).json.rows[0];
  assert.equal(runSqliteChild('exec',{db:s.db,sql:'UPDATE watch_notifications SET kind=? WHERE id=?',params:['failing',n.id]}).json.ok,true);
  const a=s.prepare('Coat',one.candidate,['--line',JSON.stringify({item_ref:'Hat',candidate_ref:two.candidate.id,product_id:'p2',variant_id:'v2',quantity:2,checked_at:NOW,price_minor:2000,currency:'GBP',selected_options:[]})]);
  s.ok(['purchase','update',a.id,'--checkout-id','group-checkout','--provider-status','ready_for_complete','--total-minor','6000','--address-id','home','--private-terms-digest','a'.repeat(64),...a.lines.flatMap((l,i)=>['--line-update',JSON.stringify({id:l.id,shop_line_id:`line-${i}`,checkout_unit_minor:2000,checkout_line_minor:i?4000:2000})])]);
  const approved=approve(s,{...a,checkout_id:'group-checkout'});assert.equal(begin(s,approved).status,0);
  const second=a.lines[1].item_id;
  assert.equal(runSqliteChild('exec',{db:s.db,sql:`CREATE TRIGGER reject_second BEFORE INSERT ON order_references WHEN NEW.item_id='${second}' BEGIN SELECT RAISE(ABORT,'injected'); END`}).json.ok,true);
  assert.notEqual(s.call(['purchase','confirm',a.id,'--checkout-id','group-checkout','--provider-status','completed','--order-id','group-order','--source','complete']).status,0);
  for(const title of ['Coat','Hat'])assert.equal(s.ok(['item','show',title]).item.status,'active');
  assert.equal(s.ok(['purchase','show',a.id]).attempt.state,'completion_attempted');
  assert.equal(runSqliteChild('query',{db:s.db,sql:'SELECT COUNT(*) AS n FROM order_references'}).json.rows[0].n,0);
  assert.equal(runSqliteChild('exec',{db:s.db,sql:'DROP TRIGGER reject_second'}).json.ok,true);
  const c=s.ok(['purchase','confirm',a.id,'--checkout-id','group-checkout','--provider-status','completed','--order-id','group-order','--source','complete','--paid-total-minor','6000','--currency','GBP']).attempt;
  assert.equal(c.order_references.length,2);
  for(const title of ['Coat','Hat']) assert.equal(s.ok(['item','show',title]).item.status,'purchased');
  for(const w of watches) assert.equal(s.ok(['watch','show',w.id]).watch.status,'stopped');
  for(const n of s.ok(['watch','notifications','--status','all']).notifications) assert.equal(n.status,'superseded');
  s.ok(['item','remove','Coat']);s.ok(['item','remove','Hat']);
  assert.equal(s.call(['purchase','show',a.id]).status,3);
});

test('seller display labels are distinct from exact Shop domain; completion UUID is persisted before sending',()=>{
  const s=session(),{candidate}=s.seed();
  const corrected=s.ok(['candidate','edit',candidate.id,'--seller','Fixture Merchant']).candidate;
  const a=s.prepare('Coat',corrected);
  s.ok(['purchase','update',a.id,'--checkout-id','label-checkout','--provider-status','ready_for_complete','--total-minor','2000','--address-id','home','--private-terms-digest','a'.repeat(64),'--line-update',JSON.stringify({id:a.lines[0].id,shop_line_id:'label-line',checkout_unit_minor:2000,checkout_line_minor:2000})]);
  const approved=approve(s,{...a,checkout_id:'label-checkout'});assert.equal(begin(s,approved).status,0);
  const attempted=s.ok(['purchase','show',a.id]).attempt;
  assert.match(attempted.completion_idempotency_key,/^[a-f0-9-]{36}$/);
  assert.notEqual(attempted.completion_idempotency_key,attempted.create_idempotency_key);
  assert.equal(begin(s,approved).status,5);
  assert.equal(s.ok(['purchase','show',a.id]).attempt.completion_idempotency_key,attempted.completion_idempotency_key);
});

test('SQLite open index rejects a second attempt through a different member line',()=>{
  const s=session(),{candidate}=s.seed(),a=s.prepare('Coat',candidate);
  const parent=runSqliteChild('query',{db:s.db,sql:'SELECT * FROM purchase_attempts WHERE id=?',params:[a.id]}).json.rows[0];
  const line=runSqliteChild('query',{db:s.db,sql:'SELECT * FROM purchase_attempt_lines WHERE attempt_id=?',params:[a.id]}).json.rows[0];
  const other='01ARZ3NDEKTSV4RRFFQ69G5FA8';
  assert.equal(runSqliteChild('insert-reserved',{db:s.db,table:'purchase_attempts',row:{...parent,id:other}}).json.ok,true);
  const rejected=runSqliteChild('insert-reserved',{db:s.db,table:'purchase_attempt_lines',row:{...line,id:'01ARZ3NDEKTSV4RRFFQ69G5FA9',attempt_id:other}});
  assert.equal(rejected.json.ok,false);assert.match(rejected.json.error,/purchase_attempt_lines.item_id/);
});

test('clock and baseline refusals leave history unchanged; visibility changes never release an open slot',()=>{
  const s=session(),{candidate}=s.seed(),a=s.prepare('Coat',candidate);
  const before=s.ok(['purchase','show',a.id]).attempt;
  assert.equal(s.call(['purchase','note',a.id,'--note','Future observation','--checked-at','2026-11-14T12:01:00.000Z']).status,2);
  assert.equal(s.call(['purchase','note',a.id,'--note','Clock went backwards'],'2026-11-14T11:59:00.000Z').status,2);
  assert.deepEqual(s.ok(['purchase','show',a.id]).attempt,before);
  s.ok(['item','archive','Coat']);assert.equal(s.call(['item','remove','Coat']).status,5);
  s.ok(['item','reopen','Coat']);assert.throws(()=>s.prepare('Coat',candidate),/open attempt/);
});

test('nonterminal state/action matrix refuses illegal actions without changing purchase show',()=>{
  const actions={
    update:['--total-minor','2000'],
    approve:['--utterance','Buy this coat','--instrument-description','Selected card'],
    'void-approval':['--reason','User changes selection'],
    'begin-completion':['--checkout-id','checkout-Coat','--provider-status','ready_for_complete','--terms-digest','a'.repeat(64)],
    'mark-unresolved':['--reason','Unknown response'],
    confirm:['--checkout-id','checkout-Coat','--provider-status','completed','--order-id','order-1','--source','complete'],
    abandon:['--reason','Stop'],fail:['--reason','Stop'],expire:['--reason','Stop'],
    'close-unresolved':['--reason','Stop','--utterance','I accept duplicate risk','--accept-duplicate-risk'],
  };
  const allowed={
    prepared:['update','approve','abandon','fail','expire'],
    approved:['update','void-approval','begin-completion','abandon','fail','expire'],
    completion_attempted:['mark-unresolved','confirm'], // fail/expire require synchronous refusal evidence.
    unresolved:['confirm','close-unresolved'],
  };
  for(const [state,legal] of Object.entries(allowed)) {
    const s=session();let a=ready(s);
    if(state!=='prepared')a=approve(s,a);
    if(['completion_attempted','unresolved'].includes(state))assert.equal(begin(s,a).status,0);
    if(state==='unresolved')s.ok(['purchase','mark-unresolved',a.id,'--reason','Lost response']);
    const before=s.ok(['purchase','show',a.id]);
    for(const [action,args] of Object.entries(actions)) {
      if(legal.includes(action))continue;
      const r=s.call(['purchase',action,a.id,...args]);
      assert.equal(r.status,5,`${state} ${action}: ${r.stdout}`);
      assert.equal(r.json.error.code,'invalid_transition');
      assert.deepEqual(s.ok(['purchase','show',a.id]),before,`${state} ${action} mutated history`);
    }
  }
});

test('unresolved confirmation requires a fresh completed requested recheck for the exact checkout',()=>{
  for(const scenario of ['stale','not-completed','unrequested-read','unrequested-confirm','wrong-checkout']) {
    const s=session(),a=approve(s,ready(s));
    assert.equal(begin(s,a,'2026-11-14T12:01:00.000Z').status,0);
    s.ok(['purchase','mark-unresolved',a.id,'--reason','Lost response'],'2026-11-14T12:01:01.000Z');
    s.ok(['purchase','note',a.id,'--note','User asked to check',
      '--checked-at',scenario==='stale'?NOW:'2026-11-14T12:01:01.000Z',
      '--provider-status',scenario==='not-completed'?'incomplete':'completed',
      ...(scenario==='unrequested-read'?[]:['--user-requested'])],'2026-11-14T12:01:02.000Z');
    const before=s.ok(['purchase','show',a.id],'2026-11-14T12:01:02.000Z');
    const r=s.call(['purchase','confirm',a.id,'--checkout-id',scenario==='wrong-checkout'?'other':a.checkout_id,
      '--provider-status','completed','--order-id','order-1','--source','get',
      ...(scenario==='unrequested-confirm'?[]:['--user-requested'])],'2026-11-14T12:01:03.000Z');
    assert.equal(r.status,5,`${scenario}: ${r.stdout}`);assert.equal(r.json.error.code,'invalid_transition');
    assert.deepEqual(s.ok(['purchase','show',a.id],'2026-11-14T12:01:02.000Z'),before);
  }
});

test('re-approval refuses at 14:59 and voids the original at exactly 15:00',()=>{
  const s=session(),a=approve(s,ready(s));
  const args=['purchase','approve',a.id,'--utterance','Buy with my selected card','--instrument-description','Selected card'];
  const before=s.ok(['purchase','show',a.id],'2026-11-14T12:14:59.000Z');
  const r=s.call(args,'2026-11-14T12:14:59.000Z');
  assert.equal(r.status,5);assert.equal(r.json.error.code,'invalid_transition');
  assert.deepEqual(s.ok(['purchase','show',a.id],'2026-11-14T12:14:59.000Z'),before);
  const next=s.ok(args,'2026-11-14T12:15:00.000Z').attempt;
  assert.equal(next.approvals.length,2);
  assert.equal(next.approvals[0].voided_at,'2026-11-14T12:15:00.000Z');
  assert.equal(next.approvals[0].void_reason,'approval expired');
  assert.equal(next.approval.approved_at,'2026-11-14T12:15:00.000Z');
  assert.equal(next.approval.valid,true);assert.notEqual(next.approval.id,a.approval.id);
  s.ok(['export'],'2026-11-14T12:15:00.000Z');
});

test('ordinary prose, foundation item references and blank manual purchase locations remain usable',()=>{
  for(const title of ['Saucepan: 24cm','Japan: Tokyo store','token=existing-title','4111111111111111']) {
    const s=session(),{candidate}=s.seed(title),a=s.prepare(title,candidate);
    assert.equal(s.ok(['purchase','show',title]).attempt.id,a.id);
    assert.equal(s.ok(['purchase','list',title]).attempts[0].id,a.id);
    s.ok(['purchase','note',title,'--note','Saucepan: 24cm; Japan: Tokyo store']);
    s.ok(['purchase','abandon',a.id,'--reason','Japan: Tokyo store']);
    assert.equal(s.ok(['item','purchase',title,'--where','Japan: Tokyo store']).item.purchase.where,'Japan: Tokyo store');
    assert.equal(s.ok(['item','purchase',title,'--where','']).item.purchase.where,null);
    assert.equal(s.ok(['item','purchase',title,'--where','   ']).item.purchase.where,null);
  }
});

test('CLI prepare uses exact JPY exponents and refuses unrepresentable KWD atomically',()=>{
  for(const [currency,price,minor,expected] of [['KWD','1','1001','precision'],['JPY','123','12300','baseline'],['JPY','123','123',null]]) {
    const s=session();s.ok(['item','add','Coat']);
    const c=s.ok(['candidate','add','Coat','--seller','fixture.example','--link','https://fixture.example/Coat','--availability','in_stock','--price-amount',price,'--price-currency',currency,'--checked-at',NOW,'--evidence','catalog']).candidate;
    s.ok(['decision','add','Coat','--candidate',c.id,'--decision','accepted']);
    const before=s.ok(['export']).data;
    const r=s.call(['purchase','prepare','Coat','--candidate',c.id,'--shop','fixture.example','--product-id','p','--variant-id','v','--checked-at',NOW,'--price-minor',minor,'--currency',currency,'--country','GB']);
    if(expected) {
      assert.equal(r.status,currency==='KWD'?2:5,r.stdout);assert.match(r.json.error.message,new RegExp(expected));
      assert.deepEqual(s.ok(['export']).data,before);
      assert.equal(s.ok(['purchase','list','Coat']).attempts.length,0);
    } else {assert.equal(r.status,0,r.stdout);assert.equal(r.json.data.attempt.lines[0].price_minor,123);}
  }
});

test('purchase update/confirm/close reject contradictory flags, unknown currencies, orphan currency and error-bearing rechecks',()=>{
  const s=session(),a=ready(s);
  const before=s.ok(['purchase','show',a.id]);
  for(const args of [
    ['purchase','update',a.id,'--delivery-minor','500','--clear-delivery'],
    ['purchase','update',a.id,'--address-id','home','--clear-address'],
    ['purchase','update',a.id,'--currency','ZZZ','--total-minor','2000'],
    ['purchase','fail',a.id,'--reason','Stop','--evidence-category','complete_declined','--provider-error-code','token=SECRET'],
    ['purchase','expire',a.id,'--reason','Stop','--evidence-category','complete_expired','--provider-error-code','expired'],
  ]) {
    const r=s.call(args);
    assert.equal(r.status,2,`${args.join(' ')} -> ${r.stdout}`);
    assert.ok(!r.stdout.includes('SECRET'));
    assert.deepEqual(s.ok(['purchase','show',a.id]),before);
  }
  const approved=approve(s,a);
  // Exact 15-minute ±1ms boundary and non-UTC offset clock.
  assert.equal(begin(s,approved,'2026-11-14T11:59:59.999Z').status,5);
  assert.equal(begin(s,approved,'2026-11-14T14:15:00.000+02:00').status,5); // == 12:15:00.000Z
  assert.equal(begin(s,approved,'2026-11-14T12:15:00.001Z').status,5);
  assert.equal(begin(s,approved,'2026-11-14T14:14:59.999+02:00').status,0); // == 12:14:59.999Z

  // Orphan currency without paid-total-minor and unknown currency ZZZ fail closed on confirm.
  assert.equal(s.call(['purchase','confirm',a.id,'--checkout-id',a.checkout_id,'--provider-status','completed','--order-id','o1','--source','complete','--currency','GBP'],'2026-11-14T12:15:00.000Z').status,2);
  assert.equal(s.call(['purchase','confirm',a.id,'--checkout-id',a.checkout_id,'--provider-status','completed','--order-id','o1','--source','complete','--paid-total-minor','2000','--currency','ZZZ'],'2026-11-14T12:15:00.000Z').status,2);

  // Recheck with error_category cannot confirm an unresolved attempt.
  s.ok(['purchase','mark-unresolved',a.id,'--reason','Timeout'],'2026-11-14T12:15:00.000Z');
  s.ok(['purchase','note',a.id,'--note','Failed read','--checked-at','2026-11-14T12:15:00.000Z','--provider-status','completed','--error-category','transport','--user-requested'],'2026-11-14T12:15:01.000Z');
  assert.equal(s.call(['purchase','confirm',a.id,'--checkout-id',a.checkout_id,'--provider-status','completed','--order-id','o1','--source','get','--user-requested'],'2026-11-14T12:15:02.000Z').status,5);
});

test('grouped firm_max requires attributable totals and BHD 3dp comparisons work exactly',()=>{
  // Grouped checkout with firm_max refuses approval when attributable_total_minor is missing.
  const s=session(),one=s.seed('Coat',['--budget-amount','25','--budget-currency','GBP','--budget-kind','firm_max']),two=s.seed('Hat');
  const g=s.prepare('Coat',one.candidate,['--line',JSON.stringify({item_ref:'Hat',candidate_ref:two.candidate.id,product_id:'p2',variant_id:'v2',quantity:1,checked_at:NOW,price_minor:2000,currency:'GBP',selected_options:[]})]);
  s.ok(['purchase','update',g.id,'--checkout-id','g-budget','--provider-status','ready_for_complete','--total-minor','4000','--address-id','home','--private-terms-digest','a'.repeat(64),...g.lines.flatMap((l,i)=>['--line-update',JSON.stringify({id:l.id,shop_line_id:`gl-${i}`,checkout_unit_minor:2000,checkout_line_minor:2000})])]);
  assert.throws(()=>approve(s,{...g,checkout_id:'g-budget'}),/allocating totals/);
  s.ok(['purchase','update',g.id,'--line-update',JSON.stringify({id:g.lines[0].id,attributable_total_minor:2501})]);
  assert.throws(()=>approve(s,{...g,checkout_id:'g-budget'}),/firm maximum/);
  s.ok(['purchase','update',g.id,'--line-update',JSON.stringify({id:g.lines[0].id,attributable_total_minor:2500})]);
  assert.equal(approve(s,{...g,checkout_id:'g-budget'}).state,'approved');

  // BHD 3-decimal exponent exact firm_max check and order materialization.
  const sb=session();
  sb.ok(['item','add','Perfume','--budget-amount','10.00','--budget-currency','BHD','--budget-kind','firm_max']);
  const cb=sb.ok(['candidate','add','Perfume','--seller','fixture.example','--link','https://fixture.example/p','--availability','in_stock','--price-amount','10.00','--price-currency','BHD','--checked-at',NOW,'--evidence','catalog']).candidate;
  sb.ok(['decision','add','Perfume','--candidate',cb.id,'--decision','accepted']);
  const ab=sb.ok(['purchase','prepare','Perfume','--candidate',cb.id,'--shop','fixture.example','--product-id','p1','--variant-id','v1','--checked-at',NOW,'--price-minor','10000','--currency','BHD','--country','BH']).attempt;
  sb.ok(['purchase','update',ab.id,'--checkout-id','chk-bhd','--provider-status','ready_for_complete','--total-minor','10001','--price-minor','10000','--address-id','home','--private-terms-digest','a'.repeat(64),'--line-update',JSON.stringify({id:ab.lines[0].id,shop_line_id:'lb-1',checkout_unit_minor:10000,checkout_line_minor:10000})]);
  assert.throws(()=>approve(sb,{...ab,checkout_id:'chk-bhd'}),/firm maximum/);
  sb.ok(['purchase','update',ab.id,'--total-minor','9999']);
  const appB=approve(sb,{...ab,checkout_id:'chk-bhd'});
  assert.equal(begin(sb,appB).status,0);
  sb.ok(['purchase','confirm',ab.id,'--checkout-id','chk-bhd','--provider-status','completed','--order-id','ord-bhd','--source','complete','--paid-total-minor','9999','--currency','BHD']);
  assert.deepEqual(sb.ok(['order','show','ord-bhd']).order.amount_paid,{amount:'9.999',currency:'BHD'});
});

test('parallel processes enforce single open slot, single completion attempt and exportable history under contention',async()=>{
  const bin=path.join(REPO,'bin/wants.mjs');
  const runAsync=(db,args)=>new Promise(resolve=>{
    const child=spawn(process.execPath,[bin,'--db',db,...args],{env:{...process.env,OPENCLAW_SHOPPING_NOW:NOW}});
    let stdout='',stderr='';
    child.stdout.on('data',d=>{stdout+=d;});
    child.stderr.on('data',d=>{stderr+=d;});
    child.on('close',status=>{let json=null;try{json=JSON.parse(stdout);}catch{}resolve({status,stdout,stderr,json});});
  });

  // 12 parallel overlapping grouped prepares -> at most 1 succeeds.
  const s1=session(),a=s1.seed('A'),b=s1.seed('B'),c=s1.seed('C');
  const prepRes=await Promise.all(Array.from({length:12},(_,i)=>i%2===0
    ?runAsync(s1.db,['purchase','prepare','A','--candidate',a.candidate.id,'--shop','fixture.example','--product-id','pA','--variant-id','vA','--checked-at',NOW,'--price-minor','2000','--currency','GBP','--country','GB','--line',JSON.stringify({item_ref:'B',candidate_ref:b.candidate.id,product_id:'pB',variant_id:'vB',quantity:1,checked_at:NOW,price_minor:2000,currency:'GBP',selected_options:[]})])
    :runAsync(s1.db,['purchase','prepare','B','--candidate',b.candidate.id,'--shop','fixture.example','--product-id','pB','--variant-id','vB','--checked-at',NOW,'--price-minor','2000','--currency','GBP','--country','GB','--line',JSON.stringify({item_ref:'C',candidate_ref:c.candidate.id,product_id:'pC',variant_id:'vC',quantity:1,checked_at:NOW,price_minor:2000,currency:'GBP',selected_options:[]})])));
  assert.equal(prepRes.filter(r=>r.status===0).length,1);
  assert.equal(prepRes.filter(r=>r.json?.error?.code==='internal'||r.stderr!=='').length,0);
  s1.ok(['export']);

  // 12 parallel begin-completion on the same approved attempt -> exactly 1 succeeds.
  const s2=session(),att=approve(s2,ready(s2));
  const begRes=await Promise.all(Array.from({length:12},()=>runAsync(s2.db,['purchase','begin-completion',att.id,'--checkout-id',att.checkout_id,'--provider-status','ready_for_complete','--terms-digest',att.approval.terms_digest])));
  assert.equal(begRes.filter(r=>r.status===0).length,1);
  assert.equal(begRes.filter(r=>r.json?.error?.code==='internal'||r.stderr!=='').length,0);
  assert.equal(s2.ok(['purchase','show',att.id]).attempt.events.filter(e=>e.kind==='begin_completion').length,1);
  s2.ok(['export']);

  // 12 parallel update vs approve vs begin-completion -> exportable and zero internal errors.
  const s3=session(),att3=approve(s3,ready(s3));
  const mixRes=await Promise.all(Array.from({length:12},(_,i)=>i%3===0
    ?runAsync(s3.db,['purchase','update',att3.id,'--total-minor',String(2000+i)])
    :i%3===1
      ?runAsync(s3.db,['purchase','approve',att3.id,'--utterance',`Buy ${i}`,'--instrument-description','Selected card'])
      :runAsync(s3.db,['purchase','begin-completion',att3.id,'--checkout-id',att3.checkout_id,'--provider-status','ready_for_complete','--terms-digest',att3.approval.terms_digest])));
  assert.equal(mixRes.filter(r=>r.json?.error?.code==='internal'||r.stderr!=='').length,0);
  s3.ok(['export']);
});
