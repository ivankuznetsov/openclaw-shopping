import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO, makeTempDir } from './helpers.mjs';
import { purchaseTermsDigest } from '../src/purchase-records.mjs';
import { session, ready, approve } from './support/purchase-session.mjs';
import { privateTermsDigest, sortObjectKeys } from '../references/private-terms-digest.mjs';
const checkout={id:'fixture-checkout',status:'ready_for_complete',currency:'GBP',line_items:[{id:'line-1',item:{id:'variant-1',product_id:'product-1',price:2000,selected_options:[{name:'Size',label:'M'}]},quantity:1,totals:[{type:'total',amount:2000}]}],totals:[{type:'subtotal',amount:2000},{type:'delivery',amount:0},{type:'total',amount:2000}],fulfillment:{methods:[{id:'shipping',type:'shipping',line_item_ids:['line-1'],destinations:[{id:'home',street_address:'1 Fiction Lane',address_country:'GB'}],selected_destination_id:'home',groups:[{id:'group-1',selected_option_id:'standard',options:[{id:'standard',delivery_date:'2026-11-20',totals:[{type:'total',amount:0}]}]}]}]}};
test('private digest is deterministic under object permutations and changes with every private term',()=>{
  const baseline=privateTermsDigest(checkout);
  const reverse=v=>Array.isArray(v)?v.map(reverse):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).reverse().map(([k,x])=>[k,reverse(x)])):v;
  assert.equal(privateTermsDigest(reverse(checkout)),baseline);
  for(const edit of [c=>c.status='incomplete',c=>c.line_items[0].quantity=2,c=>c.totals.at(-1).amount=2100,c=>c.fulfillment.methods[0].destinations[0].street_address='2 Fiction Lane',c=>c.fulfillment.methods[0].groups[0].options[0].delivery_date='2026-11-21']) {
    const c=structuredClone(checkout);edit(c);assert.notEqual(privateTermsDigest(c),baseline);
  }
  const c=structuredClone(checkout);c.unrecognized_terms={tax:100};assert.throws(()=>privateTermsDigest(c));
  const ignored=structuredClone(checkout);ignored.payment={instruments:[{credential:'private-synthetic'}]};ignored.buyer={email:'private@example.invalid'};
  assert.equal(privateTermsDigest(ignored),baseline);
});

test('installed-skill digest recipes run verbatim from an unrelated current directory',()=>{
  const dir=makeTempDir(),installed=path.join(dir,'installed shopping skill');
  fs.symlinkSync(path.resolve(REPO),installed,'dir');
  const s=session(),a=approve(s,ready(s));
  const safe={attempt:a,lines:a.lines,instrument:a.approval};
  fs.writeFileSync(path.join(dir,'checkout.json'),JSON.stringify(checkout),{mode:0o600});
  fs.writeFileSync(path.join(dir,'safe.json'),JSON.stringify(safe),{mode:0o600});
  const doc=fs.readFileSync(path.join(REPO,'references/purchase.md'),'utf8');
  const recipes=doc.split('\n').filter(line=>line.startsWith('node '));
  assert.equal(recipes.length,2);
  for(const [i,command] of recipes.entries()) {
    const r=spawnSync('sh',['-c',command],{cwd:dir,env:{...process.env,WANTS_SKILL_DIR:installed,terms_dir:dir},encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    assert.equal(r.stdout.trim(),i===0?privateTermsDigest(checkout):purchaseTermsDigest(safe.attempt,safe.lines,safe.instrument));
    assert.equal(r.stderr,'');
  }
});

test('private digest fails closed on deep/circular nesting, bad UCP quantity_unit, unvalidated fields, non-JSON values and prototype keys',()=>{
  const validWithUnit=structuredClone(checkout);
  validWithUnit.line_items[0].item.quantity_unit={unit:'C62',display_text:'each',scale:0,increment:1};
  const d1=privateTermsDigest(validWithUnit);
  assert.match(d1,/^[a-f0-9]{64}$/);
  const validKg=structuredClone(checkout);
  validKg.line_items[0].item.quantity_unit={unit:'KGM',display_text:'kg',scale:3,increment:1};
  assert.notEqual(privateTermsDigest(validKg),d1);

  // Deep nesting and cycles fail closed with a normal Error, never RangeError.
  const deep=structuredClone(checkout);
  let cur={}; deep.fulfillment.methods[0].destinations[0].nested=cur;
  for(let i=0;i<5000;i++){cur.a={};cur=cur.a;}
  assert.throws(()=>privateTermsDigest(deep),err=>!(err instanceof RangeError));

  const cyclic=structuredClone(checkout);
  cyclic.fulfillment.methods[0].destinations[0].self=cyclic.fulfillment.methods[0].destinations[0];
  assert.throws(()=>privateTermsDigest(cyclic),err=>!(err instanceof RangeError));
  assert.throws(()=>sortObjectKeys(cyclic),err=>!(err instanceof RangeError));

  const badMutations=[
    c=>{c.discounts={codes:['SAVE10']};},
    c=>{c.line_items[0].item.quantity_unit={unit:'C62',display_text:'each',scale:1};},
    c=>{c.line_items[0].item.quantity_unit={unit:'KGM',display_text:'kg',scale:16};},
    c=>{c.line_items[0].item.quantity_unit={unit:'KGM',display_text:'kg',extra:true};},
    c=>{c.line_items[0].parent_id=42;},
    c=>{c.totals[0].display_text={bad:true};},
    c=>{c.fulfillment.methods[0].id=99;},
    c=>{c.fulfillment.methods[0].line_item_ids=[{bad:1}];},
    c=>{c.fulfillment.methods[0].groups[0].line_item_ids='line-1';},
    c=>{c.fulfillment.methods[0].groups[0].options[0].delivery_date={bad:1};},
    c=>{c.fulfillment.methods[0].destinations[0].badNum=NaN;},
    c=>{c.fulfillment.methods[0].destinations[0].badInf=Infinity;},
    c=>{c.fulfillment.methods[0].destinations[0].badBig=1n;},
    c=>{c.fulfillment.methods[0].destinations[0].badDate=new Date();},
    c=>{c.fulfillment.methods[0].destinations[0]=JSON.parse('{"__proto__":{"polluted":true},"id":"home"}');},
  ];
  for(const mutate of badMutations){
    const c=structuredClone(checkout); mutate(c);
    assert.throws(()=>privateTermsDigest(c));
  }
  assert.throws(()=>privateTermsDigest(Object.create(checkout)));
});

test('private digest CLI enforces owner-only non-symlink UTF-8 regular files, -- separator and symlinked entrypoints',()=>{
  const dir=makeTempDir();
  const script=path.join(REPO,'references/private-terms-digest.mjs');
  const expected=privateTermsDigest(checkout);

  const priv=path.join(dir,'checkout.json');
  fs.writeFileSync(priv,JSON.stringify(checkout),{mode:0o600});
  fs.chmodSync(priv,0o600);
  const ok=spawnSync(process.execPath,[script,priv],{encoding:'utf8'});
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(ok.stdout.trim(),expected);

  // Leading-dash filename requires --.
  const dash=path.join(dir,'-checkout.json');
  fs.writeFileSync(dash,JSON.stringify(checkout),{mode:0o600});
  fs.chmodSync(dash,0o600);
  assert.equal(spawnSync(process.execPath,[script,'--help'],{encoding:'utf8'}).status,2);
  const okDash=spawnSync(process.execPath,[script,'--',dash],{encoding:'utf8'});
  assert.equal(okDash.status,0,okDash.stderr);
  assert.equal(okDash.stdout.trim(),expected);

  // Symlinked input file refused.
  const sym=path.join(dir,'link.json');
  fs.symlinkSync(priv,sym);
  assert.equal(spawnSync(process.execPath,[script,sym],{encoding:'utf8'}).status,2);

  // Group/world-readable input file refused.
  const pub=path.join(dir,'world.json');
  fs.writeFileSync(pub,JSON.stringify(checkout),{mode:0o644});
  fs.chmodSync(pub,0o644);
  assert.equal(spawnSync(process.execPath,[script,pub],{encoding:'utf8'}).status,2);

  // Directory refused.
  assert.equal(spawnSync(process.execPath,[script,dir],{encoding:'utf8'}).status,2);

  // Invalid UTF-8 bytes refused (no silent U+FFFD collision).
  const badUtf8=path.join(dir,'bad-utf8.json');
  const raw=Buffer.from(JSON.stringify(checkout),'utf8');
  const idx=raw.indexOf('Fiction');
  fs.writeFileSync(badUtf8,Buffer.concat([raw.subarray(0,idx),Buffer.from([0x80]),raw.subarray(idx)]),{mode:0o600});
  fs.chmodSync(badUtf8,0o600);
  assert.equal(spawnSync(process.execPath,[script,badUtf8],{encoding:'utf8'}).status,2);

  // Oversized (>4 MiB) file refused.
  const huge=path.join(dir,'huge.json');
  fs.writeFileSync(huge,Buffer.alloc(4*1024*1024+16,0x20),{mode:0o600});
  fs.chmodSync(huge,0o600);
  assert.equal(spawnSync(process.execPath,[script,huge],{encoding:'utf8'}).status,2);

  // Symlinked skill dir works even under --preserve-symlinks-main.
  const symSkill=path.join(dir,'sym-skill');
  fs.symlinkSync(path.resolve(REPO),symSkill,'dir');
  const pres=spawnSync(process.execPath,['--preserve-symlinks-main',path.join(symSkill,'references/private-terms-digest.mjs'),priv],{encoding:'utf8'});
  assert.equal(pres.status,0,pres.stderr);
  assert.equal(pres.stdout.trim(),expected);
});
