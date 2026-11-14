// Agent-side private file helper. This is outside the wants CLI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const fail=()=>{throw new Error('unsupported checkout terms shape; review provider schema before proceeding');};
function object(v,keys) {
  if (!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!keys.includes(k))) fail();
}
function text(v) {if(typeof v!=='string'||!v) fail();}
function amount(v) {if(!Number.isSafeInteger(v)||v<0) fail();}
function totals(v) {
  if(!Array.isArray(v)) fail();
  for(const t of v){object(t,['type','amount','display_text']);text(t.type);amount(t.amount);}
}
export function privateTermsProjection(c) {
  object(c,['id','status','currency','line_items','totals','fulfillment','payment','buyer','messages','links','continue_url','order','ucp','expires_at','signals','attribution','next']);
  text(c.id);text(c.status);if(!/^[A-Z]{3}$/.test(c.currency)) fail();
  if(!Array.isArray(c.line_items)||!c.line_items.length) fail();
  for(const l of c.line_items){
    object(l,['id','item','quantity','totals','parent_id']);text(l.id);
    object(l.item,['id','product_id','title','price','selected_options','quantity_unit']);text(l.item.id);amount(l.item.price);
    if(l.item.product_id!=null) text(l.item.product_id);
    if(!Number.isSafeInteger(l.quantity)||l.quantity<1) fail();
    if(l.item.selected_options!=null){
      if(!Array.isArray(l.item.selected_options)) fail();
      for(const o of l.item.selected_options){object(o,['name','label']);text(o.name);text(o.label);}
    }
    totals(l.totals);
  }
  totals(c.totals);
  if(!c.totals.some(t=>t.type==='total')) fail();
  object(c.fulfillment,['methods']);
  if(!Array.isArray(c.fulfillment.methods)) fail();
  const methods=c.fulfillment.methods;
  for(const m of methods){
    object(m,['id','type','line_item_ids','destinations','selected_destination_id','groups']);text(m.type);
    if(!Array.isArray(m.line_item_ids)) fail();
    if(m.destinations!=null && (!Array.isArray(m.destinations)||m.destinations.some(d=>!d||typeof d!=='object'||Array.isArray(d)))) fail();
    if(m.selected_destination_id!=null) text(m.selected_destination_id);
    if(m.groups!=null){
      if(!Array.isArray(m.groups)) fail();
      for(const g of m.groups){
        object(g,['id','line_item_ids','options','selected_option_id']);text(g.id);
        if(g.selected_option_id!=null) text(g.selected_option_id);
        if(g.options!=null){
          if(!Array.isArray(g.options)) fail();
          for(const o of g.options){object(o,['id','title','description','totals','min_delivery_date','max_delivery_date','delivery_date']);text(o.id);if(o.totals!=null)totals(o.totals);}
        }
      }
    }
  }
  return {version:1,checkout_id:c.id,status:c.status,currency:c.currency,
    destinations:methods.map(m=>m.destinations??null),selected_destination_id:methods.map(m=>m.selected_destination_id??null),
    lines:c.line_items.map(l=>({id:l.id,product_id:l.item.product_id??null,variant_id:l.item.id,selected_options:l.item.selected_options??null,quantity:l.quantity,unit_price:l.item.price,totals:l.totals,parent_id:l.parent_id??null,quantity_unit:l.item.quantity_unit??null})),
    totals:c.totals,delivery:{methods:methods.map(m=>({id:m.id??null,type:m.type,line_item_ids:m.line_item_ids,groups:m.groups??null}))}};
}
export function sortObjectKeys(v) {
  if(Array.isArray(v)) return v.map(sortObjectKeys);
  if(v!==null&&typeof v==='object') return Object.fromEntries(Object.keys(v).sort().map(k=>[k,sortObjectKeys(v[k])]));
  return v;
}
export function privateTermsDigest(checkout) {
  return createHash('sha256').update(JSON.stringify(sortObjectKeys(privateTermsProjection(checkout))),'utf8').digest('hex');
}
if(process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(path.resolve(process.argv[1]))===fileURLToPath(import.meta.url)) {
  try {
    if(process.argv.length!==3) fail();
    process.stdout.write(privateTermsDigest(JSON.parse(fs.readFileSync(process.argv[2],'utf8')))+'\n');
  } catch { process.stderr.write('cannot digest private checkout: invalid file or unsupported terms shape\n');process.exitCode=2; }
}
