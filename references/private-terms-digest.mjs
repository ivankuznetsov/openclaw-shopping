// Agent-side private file helper. This is outside the wants CLI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const MAX_DEPTH = 32;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const fail=()=>{throw new Error('unsupported checkout terms shape; review provider schema before proceeding');};
function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
function object(v,keys) {
  if (!isPlainObject(v)) fail();
  const own = Object.keys(v);
  if (own.some(k=>FORBIDDEN_KEYS.has(k)||!keys.includes(k))) fail();
}
function text(v) {if(typeof v!=='string'||!v) fail();}
function optString(v) {if(v!=null&&typeof v!=='string') fail();}
function amount(v) {if(!Number.isSafeInteger(v)||v<0) fail();}
function assertJsonValue(v, depth = 0, active = new Set()) {
  if (depth > MAX_DEPTH) fail();
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return;
  if (typeof v === 'number') { if (!Number.isFinite(v)) fail(); return; }
  if (typeof v !== 'object') fail();
  if (active.has(v)) fail();
  active.add(v);
  try {
    if (Array.isArray(v)) {
      for (const el of v) assertJsonValue(el, depth + 1, active);
      return;
    }
    if (!isPlainObject(v)) fail();
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) fail();
      assertJsonValue(v[k], depth + 1, active);
    }
  } finally {
    active.delete(v);
  }
}
function quantityUnit(v) {
  object(v, ['unit', 'display_text', 'scale', 'increment']);
  text(v.unit); text(v.display_text);
  if (v.scale != null && (!Number.isSafeInteger(v.scale) || v.scale < 0 || v.scale > 15)) fail();
  if (v.unit === 'C62' && v.scale != null && v.scale !== 0) fail();
  if (v.increment != null && (!Number.isSafeInteger(v.increment) || v.increment < 1)) fail();
}
function totals(v) {
  if(!Array.isArray(v)) fail();
  for(const t of v){object(t,['type','amount','display_text']);text(t.type);amount(t.amount);optString(t.display_text);}
}
export function privateTermsProjection(c) {
  object(c,['id','status','currency','line_items','totals','fulfillment','payment','buyer','messages','links','continue_url','order','ucp','expires_at','signals','attribution','next']);
  text(c.id);text(c.status);if(typeof c.currency!=='string'||!/^[A-Z]{3}$/.test(c.currency)) fail();
  if(!Array.isArray(c.line_items)||!c.line_items.length) fail();
  for(const l of c.line_items){
    object(l,['id','item','quantity','totals','parent_id']);text(l.id);
    if(l.parent_id!=null) text(l.parent_id);
    object(l.item,['id','product_id','title','price','selected_options','quantity_unit']);text(l.item.id);amount(l.item.price);
    if(l.item.product_id!=null) text(l.item.product_id);
    optString(l.item.title);
    if(l.item.quantity_unit!=null) quantityUnit(l.item.quantity_unit);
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
    if(m.id!=null) text(m.id);
    if(!Array.isArray(m.line_item_ids)||m.line_item_ids.some(x=>typeof x!=='string'||!x)) fail();
    if(m.destinations!=null){
      if(!Array.isArray(m.destinations)) fail();
      for(const d of m.destinations){if(!isPlainObject(d)) fail(); assertJsonValue(d);}
    }
    if(m.selected_destination_id!=null) text(m.selected_destination_id);
    if(m.groups!=null){
      if(!Array.isArray(m.groups)) fail();
      for(const g of m.groups){
        object(g,['id','line_item_ids','options','selected_option_id']);text(g.id);
        if(g.line_item_ids!=null&&(!Array.isArray(g.line_item_ids)||g.line_item_ids.some(x=>typeof x!=='string'||!x))) fail();
        if(g.selected_option_id!=null) text(g.selected_option_id);
        if(g.options!=null){
          if(!Array.isArray(g.options)) fail();
          for(const o of g.options){
            object(o,['id','title','description','totals','min_delivery_date','max_delivery_date','delivery_date']);
            text(o.id);
            for(const k of ['title','description','min_delivery_date','max_delivery_date','delivery_date']) optString(o[k]);
            if(o.totals!=null)totals(o.totals);
          }
        }
      }
    }
  }
  return {version:1,checkout_id:c.id,status:c.status,currency:c.currency,
    destinations:methods.map(m=>m.destinations??null),selected_destination_id:methods.map(m=>m.selected_destination_id??null),
    lines:c.line_items.map(l=>({id:l.id,product_id:l.item.product_id??null,variant_id:l.item.id,selected_options:l.item.selected_options??null,quantity:l.quantity,unit_price:l.item.price,totals:l.totals,parent_id:l.parent_id??null,quantity_unit:l.item.quantity_unit??null})),
    totals:c.totals,delivery:{methods:methods.map(m=>({id:m.id??null,type:m.type,line_item_ids:m.line_item_ids,groups:m.groups??null}))}};
}
export function sortObjectKeys(v, depth = 0, active = new Set()) {
  if (depth > MAX_DEPTH) fail();
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') { if (!Number.isFinite(v)) fail(); return v; }
  if (typeof v !== 'object') fail();
  if (active.has(v)) fail();
  active.add(v);
  try {
    if (Array.isArray(v)) return v.map(el => sortObjectKeys(el, depth + 1, active));
    if (!isPlainObject(v)) fail();
    const keys = Object.keys(v);
    if (keys.some(k => FORBIDDEN_KEYS.has(k))) fail();
    return Object.fromEntries(keys.sort().map(k => [k, sortObjectKeys(v[k], depth + 1, active)]));
  } finally {
    active.delete(v);
  }
}
export function privateTermsDigest(checkout) {
  return createHash('sha256').update(JSON.stringify(sortObjectKeys(privateTermsProjection(checkout))),'utf8').digest('hex');
}
function readPrivateCheckoutFile(filePath) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, openFlags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) fail();
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) fail();
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_FILE_BYTES) fail();
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
    return JSON.parse(text);
  } finally {
    fs.closeSync(fd);
  }
}
if(process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(path.resolve(process.argv[1]))===fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const args = process.argv.slice(2);
    let filePath;
    if (args.length === 1 && !args[0].startsWith('-')) filePath = args[0];
    else if (args.length === 2 && args[0] === '--') filePath = args[1];
    else fail();
    process.stdout.write(privateTermsDigest(readPrivateCheckoutFile(filePath))+'\n');
  } catch { process.stderr.write('cannot digest private checkout: invalid file or unsupported terms shape\n');process.exitCode=2; }
}
