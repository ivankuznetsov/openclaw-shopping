import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {session,NOW} from './support/purchase-session.mjs';
import {Workflow,fixture} from './support/shop-workflow.mjs';
import {runSqliteChild} from './helpers.mjs';
function setup(){const s=session(),{candidate}=s.seed(),w=new Workflow(s);w.preflight('Coat',candidate);const fresh=w.refresh('Coat',candidate),a=w.reserve('Coat',fresh);w.create(a);const current=w.record(a,fixture('get-ready').data.checkout);return {s,w,a:current};}

test('fixture workflow refreshes history in explicit GB/GBP context and exposes messages/link before approval',()=>{
  const {s,w,a}=setup();
  const candidate=s.ok(['candidate','list','Coat']).candidates[0];
  assert.equal(candidate.history.length,1);assert.equal(candidate.delivery,null);assert.equal(candidate.checked_at,NOW);
  assert.deepEqual(w.actions.find(a=>a.command==='shop catalog get').context,{address_country:'GB',currency:'GBP'});
  const create=w.actions.find(a=>a.command==='shop checkout create');assert.equal(create.arguments.checkout.line_items[0].item.id,'variant-1');assert.equal(create.arguments.meta['idempotency-key'],a.create_idempotency_key);
  assert.ok(w.messages.includes(fixture('get-ready').data.checkout.continue_url));
  for(const utterance of ['ok','looks good'])assert.equal(w.approve(a,utterance).reask,true);
  assert.equal(s.ok(['purchase','show',a.id]).attempt.state,'prepared');
  const approved=w.approve(a,'Buy this exact coat for GBP 20 using the selected fixture card');
  const confirmed=w.complete(approved);assert.equal(confirmed.state,'confirmed');assert.equal(w.ledger.length,1);
  assert.ok(JSON.stringify(w.sentInstrument)===JSON.stringify({...fixture('get-ready').data.checkout.payment.instruments[0],selected:true}),'entire selected offered instrument is preserved');
  assert.equal(s.ok(['item','list']).items.length,0);
  assert.equal(confirmed.order_references[0].order_ref,'123-1234567-1234567');
});

test('fresh driver after either crash window never sends completion a second time',()=>{
  for(const crash of ['before_send','after_send']){
    const {s,w,a}=setup(),approved=w.approve(a,'Buy the coat now using this exact card');
    w.complete(approved,fixture('completed'),{crash});
    const restart=new Workflow(s,w.ledger);
    assert.equal(restart.complete(approved).refused,true);
    assert.equal(s.ok(['item','show','Coat']).item.status,'active');
    let current=restart.recheck(approved,fixture('completed-no-order'),{orderSearch:fixture('order-search-match')});
    assert.equal(current.state,'unresolved');
    current=restart.recheck(approved,fixture('read-retryable'),{secondRead:fixture('read-failed'),orderSearch:fixture('order-search-empty')});
    assert.equal(current.state,'unresolved');assert.match(current.warning,/outcome unknown/);
    assert.equal(restart.complete(approved).refused,true);
    current=restart.recheck(approved,fixture('completed'));assert.equal(current.state,'confirmed');
    assert.equal(w.ledger.length,crash==='after_send'?1:0);
  }
});

test('ambiguous completion responses stay unresolved; synchronous typed refusals close safely with no retry',()=>{
  for(const name of ['timeout','completed-no-order','create-incomplete','read-failed','declined','validation-refused','expired-refusal']){
    const {s,w,a}=setup(),approved=w.approve(a,'Buy the coat now using this exact card');
    const result=w.complete(approved,fixture(name));
    assert.equal(result.state,name==='expired-refusal'?'expired':['declined','validation-refused'].includes(name)?'failed':'unresolved');
    assert.equal(w.ledger.length,1);assert.equal(w.complete(approved).refused,true);
    assert.equal(s.ok(['item','show','Coat']).item.status,'active');
  }
});

test('unsupported CLI/auth/catalog and escalation follow manual handoff without a purchase assertion',()=>{
  for(const config of [{installed:false},{capable:false},{signedIn:false}]){
    const s=session(),{candidate}=s.seed(),w=new Workflow(s);const result=w.preflight('Coat',candidate,config);
    assert.equal(result,config.signedIn===false?'paused':'manual');assert.equal(w.ledger.length,0);
    s.ok(['item','add','Another saved want']);assert.equal(s.ok(['purchase','list','Coat']).attempts.length,0);
  }
  const {s,w,a}=setup();const handoff=w.record(a,fixture('requires-escalation').data.checkout);
  assert.equal(handoff.mode,'handoff');assert.equal(s.ok(['item','show','Coat']).item.status,'active');
  assert.equal(w.abandonHandoff(handoff,fixture('completed')).offerManualRecord,true);
  assert.equal(w.abandonHandoff(handoff,fixture('read-failed')).duplicateWarningRequired,true);
  assert.equal(w.abandonHandoff(handoff,fixture('read-failed'),{warnedDecision:true}).state,'abandoned');
});

test('private fixture payloads never enter rows, exports or output; human credential errors never echo values',()=>{
  const {s,w,a}=setup();w.approve(a,'Buy the coat now using this exact card');
  const dump=s.ok(['export']);const output=JSON.stringify(dump);
  const rows=runSqliteChild('query',{db:s.db,sql:'SELECT * FROM purchase_attempts'}).stdout;
  const dbBytes=fs.readFileSync(s.db).toString('latin1');
  for(const forbidden of ['PRIVATE_INSTRUMENT_SENTINEL','Synthetic Address Sentinel Lane','fixture@example.invalid'])for(const text of [output,rows,dbBytes])assert.ok(!text.includes(forbidden),'private payload absent');
  assert.ok(output.includes('PRIVATE_LINK_SENTINEL'),'complete private link deliberately survives');
  for(const secret of ['4111-1111-1111-1111','card 4111 1111 1111 1111 12/29','4111111111111111-12/29','token=PRIVATE_CREDENTIAL_SENTINEL']){
    const r=s.call(['purchase','note',a.id,'--note',secret]);assert.equal(r.status,2);assert.ok(!r.stdout.includes(secret));assert.equal(r.stderr,'');
  }
  const r=s.call(['purchase','update',a.id,'--line-update',JSON.stringify({id:a.lines[0].id,instrument:{token:'PRIVATE_INSTRUMENT_SENTINEL'}})]);assert.equal(r.status,2);assert.ok(!r.stdout.includes('PRIVATE_INSTRUMENT_SENTINEL'));
});

test('refreshed selection/identity/stock and unrepresentable catalog money block checkout; changed price needs separate confirmation',()=>{
  for(const change of [p=>p.seller.domain='other.example',p=>p.variant.availability='out_of_stock',p=>p.variant.selected_options[0].label='L',p=>{p.variant.price={amount:1001,currency:'KWD'};}]){
    const s=session(),{candidate}=s.seed(),w=new Workflow(s),f=fixture('catalog');change(f.data.product);
    assert.equal(w.refresh('Coat',candidate,f).blocked,true);assert.equal(w.actions.some(a=>a.command==='shop checkout create'),false);
  }
  const s=session(),{candidate}=s.seed(),w=new Workflow(s),f=fixture('catalog');f.data.product.variant.price.amount=2100;
  const fresh=w.refresh('Coat',candidate,f);assert.equal(fresh.changedTerms,true);
  assert.equal(w.reserve('Coat',fresh).needsChangedTermsConfirmation,true);
  assert.equal(s.ok(['purchase','list','Coat']).attempts.length,0);
  const a=w.reserve('Coat',fresh,{confirmChanged:true});assert.equal(a.lines[0].price_minor,2100);
  const changed=s.ok(['candidate','add','Coat','--seller',candidate.seller,'--link','https://fixture.example/different','--variant',candidate.variant,'--condition',candidate.condition,'--availability','in_stock','--price-amount','21','--price-currency','GBP','--checked-at',NOW,'--evidence','catalog']).candidate;
  s.ok(['purchase','abandon',a.id,'--reason','Re-research changed identity']);
  assert.throws(()=>s.prepare('Coat',changed,['--price-minor','2100']),/chosen candidate/);
});

test('fresh changed terms refuse completion until update and explicit re-approval; create arguments fit discovered schema',()=>{
  const {s,w,a}=setup(),approved=w.approve(a,'Buy this coat with the selected card');
  const changed=fixture('update-ready');
  assert.equal(w.complete(approved,fixture('completed'),{freshRead:changed}).refused,true);assert.equal(w.ledger.length,0);
  const next=w.record(a,changed.data.checkout);assert.equal(next.state,'prepared');assert.ok(next.approvals[0].voided_at);
  const again=w.approve(next,'Buy two coats for GBP 40 with this exact card');
  const completed=fixture('completed');completed.data.checkout.order.total.amount=4000;
  assert.equal(w.complete(again,completed,{freshRead:changed}).state,'confirmed');assert.equal(w.ledger.length,1);
  const schema=fixture('create-arguments.schema'),args=w.actions.find(a=>a.command==='shop checkout create').arguments;
  for(const k of Object.keys(args))assert.ok(Object.hasOwn(schema.properties,k));
  for(const k of schema.required)assert.ok(Object.hasOwn(args,k));
  assert.equal(args.checkout.context.address_country,'GB');assert.equal(args.checkout.context.currency,'GBP');
  assert.equal(args.checkout.line_items[0].item.id,'variant-1');assert.match(args.meta['idempotency-key'],/^[a-f0-9-]{36}$/);
});

test('successful merchant remains confirmed when another merchant outcome becomes unknown',()=>{
  const {s,w,a}=setup();assert.equal(w.complete(w.approve(a,'Buy the coat with the selected card')).state,'confirmed');
  const other=s.seed('Hat');
  const c=s.ok(['candidate','add','Hat','--seller','second.example','--link','https://second.example/Hat','--variant','M','--condition','new','--availability','in_stock','--price-amount','20','--price-currency','GBP','--checked-at',NOW,'--evidence','catalog']).candidate;
  s.ok(['decision','add','Hat','--candidate',c.id,'--decision','accepted']);
  const b=new Workflow(s),catalog=fixture('catalog');catalog.data.product.seller.domain='second.example';catalog.data.product.url=c.link;
  const reserved=b.reserve('Hat',b.refresh('Hat',c,catalog));
  const read=fixture('get-ready');read.data.checkout.id='checkout-Hat';
  const prepared=b.record(reserved,read.data.checkout),approved=b.approve(prepared,'Buy the hat with the selected card');
  assert.equal(b.complete(approved,fixture('timeout'),{freshRead:read}).state,'unresolved');
  assert.equal(s.ok(['purchase','show',a.id]).attempt.state,'confirmed');assert.equal(s.ok(['item','show','Coat']).item.status,'purchased');
});

test('unknown purchase commands refuse without reflecting credential arguments',()=>{
  const s=session();const r=s.call(['purchase','unsupported','--instrument','token=PRIVATE_CREDENTIAL_SENTINEL']);
  assert.equal(r.status,2);assert.ok(!r.stdout.includes('PRIVATE_CREDENTIAL_SENTINEL'));assert.equal(r.stderr,'');
});

test('lost create response retains keyed reservation with no automatic replacement',()=>{
  const s=session(),{candidate}=s.seed(),w=new Workflow(s),fresh=w.refresh('Coat',candidate),a=w.reserve('Coat',fresh);
  const result=w.create(a,fixture('timeout'));
  assert.equal(result.state,'prepared');assert.equal(result.checkout_id,null);
  assert.equal(w.actions.filter(a=>a.command==='shop checkout create').length,1);assert.equal(w.ledger.length,0);
  assert.throws(()=>w.reserve('Coat',fresh),/open attempt/);
});

test('purchase references preserve foundation lookup without reflecting missing credential-like references',()=>{
  const s=session(),secret='token=PRIVATE_REFERENCE_SENTINEL';
  assert.equal(s.call(['purchase','show','01A4111111111111111BCDEFGH']).status,3,'typed ULID references are exempt from prose heuristics');
  for(const args of [['purchase','show',secret],['purchase','list',secret],['purchase','note',secret,'--note','Safe note']]){
    const r=s.call(args);assert.equal(r.status,3,r.stdout);assert.ok(!r.stdout.includes('PRIVATE_REFERENCE_SENTINEL'));assert.equal(r.stderr,'');
  }
  const {candidate}=s.seed();
  const r=s.call(['purchase','preflight','Coat','--candidate',secret,'--status','supported','--checked-at',NOW]);assert.equal(r.status,2);assert.ok(!r.stdout.includes('PRIVATE_REFERENCE_SENTINEL'));
});
