// Typed purchase records shared by command writes and transfer validation.
import { createHash } from 'node:crypto';
import { isUlid } from './ids.mjs';
import { invalid, canonicalTimestamp, validateCurrency, validateEnum } from './validate.mjs';

export const PURCHASE_STATES = ['prepared','approved','completion_attempted','unresolved','confirmed','failed','abandoned','expired'];
export const APPROVAL_TTL_MS = 15 * 60 * 1000;
// Event kind -> prior state -> resulting state, shared by writes and import.
export const PURCHASE_TRANSITIONS = {
  prepared: {null:'prepared'},
  updated: {prepared:'prepared',approved:'prepared'},
  approved: {prepared:'approved',approved:'approved'},
  voided: {approved:'prepared'},
  begin_completion: {approved:'completion_attempted'},
  unresolved: {completion_attempted:'unresolved'},
  confirmed: {completion_attempted:'confirmed',unresolved:'confirmed'},
  failed: {prepared:'failed',approved:'failed',completion_attempted:'failed'},
  expired: {prepared:'expired',approved:'expired',completion_attempted:'expired'},
  abandoned: {prepared:'abandoned',approved:'abandoned'},
  closed_unresolved: {unresolved:'abandoned'},
  note: Object.fromEntries(PURCHASE_STATES.map(s=>[s,s])),
  recheck: Object.fromEntries(PURCHASE_STATES.map(s=>[s,s])),
};
export function validPurchaseTransition(kind,prior,next) {
  return Object.hasOwn(PURCHASE_TRANSITIONS[kind]??{},prior) && PURCHASE_TRANSITIONS[kind][prior]===next;
}
export const TERMINAL_PURCHASE_STATES = ['confirmed','failed','abandoned','expired'];
export const PURCHASE_TABLES = ['purchase_attempts','purchase_attempt_lines','purchase_approvals','purchase_attempt_events','order_references'];
export const isOpenPurchase = state => !TERMINAL_PURCHASE_STATES.includes(state);

export function purchaseRef(v, field = 'reference', max = 2048) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\x00-\x1f\x7f]/.test(v)) invalid(`${field} must be bounded nonempty text`);
  return v; // Provider references/opaque URLs must stay byte-for-byte exact.
}
function luhn(s) {
  let sum = 0;
  for (let i = s.length - 1, double = false; i >= 0; i--, double = !double) {
    let n = Number(s[i]); if (double) { n *= 2; if (n > 9) n -= 9; } sum += n;
  }
  return sum % 10 === 0;
}
function cardNetwork(s) {
  const n = s.length, p = k => Number(s.slice(0,k));
  return (s[0] === '4' && [13,16,19].includes(n)) ||
    (n === 16 && ((p(2)>=51 && p(2)<=55) || (p(4)>=2221 && p(4)<=2720))) ||
    (n === 15 && /^(34|37)/.test(s)) ||
    ([16,19].includes(n) && (p(4)===6011 || p(2)===65 || (p(3)>=644 && p(3)<=649) || (p(6)>=622126 && p(6)<=622925))) ||
    ([16,17,18,19].includes(n) && p(4)>=3528 && p(4)<=3589) ||
    (n === 14 && ((p(3)>=300 && p(3)<=305) || p(2)===36 || [38,39].includes(p(2))));
}
export function purchaseText(v, field = 'text', max = 1000) {
  purchaseRef(v,field,max);
  // Check every plausible prefix before expiry/CVV digits can mask a PAN.
  // Group boundaries stay significant: never join arbitrary order references.
  const contiguous = v.match(/(?<![\d-])\d{13,}(?!\d)/g) || [];
  const grouped = v.match(/(?<![\d-])\d{4}(?:[ -]\d{1,4})+(?!\d)/g) || [];
  const pan = s => cardNetwork(s) && luhn(s);
  const hasPan = contiguous.some(r => {
    for (let n=13;n<=Math.min(19,r.length);n++) if (pan(r.slice(0,n))) return true;
    return false;
  }) || grouped.some(r => {
    let prefix='';
    for (const group of r.split(/[ -]/)) { prefix+=group; if (pan(prefix)) return true; }
    return false;
  });
  if (hasPan || /(?:\bbearer\s+|\b(?:token|password|secret|credential|api[_ -]?key|cvv|cvc|pan)\s*[:=]|-----BEGIN .*PRIVATE KEY)/i.test(v)) invalid(`${field} contains disallowed credential data`);
  return v;
}
export function purchaseMinor(v, field = 'amount_minor') {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 0) invalid(`${field} must be a nonnegative safe integer`);
  return n;
}
export function purchaseQuantity(v, field = 'quantity') {
  const n = purchaseMinor(v,field); if (n < 1) invalid(`${field} must be positive`); return n;
}
export function purchaseUuid(v, field = 'idempotency_key') {
  if (typeof v !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v)) invalid(`${field} must be a canonical UUID`); return v;
}
export function purchaseTimestamp(v, field = 'timestamp') {
  const t=canonicalTimestamp(v); if (!t || t !== v) invalid(`${field} must be a canonical ISO instant`); return t;
}
export function purchaseDigest(v, field = 'terms_digest') {
  if (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) invalid(`${field} must be a SHA-256 hex digest`); return v;
}
export function purchaseUrl(v,field='url') {
  purchaseRef(v,field,8192); let u; try { u=new URL(v); } catch { invalid(`${field} must be an HTTP(S) URL`); }
  if (!['https:','http:'].includes(u.protocol) || u.username || u.password) invalid(`${field} must be an HTTP(S) URL`); return v;
}
export function purchaseShop(v, field='shop') {
  purchaseRef(v,field,253); if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z0-9-]+$/.test(v)) invalid(`${field} must be the seller domain`); return v;
}
export function purchaseCurrency(v, field='currency') {
  if (typeof v !== 'string' || validateCurrency(v,field)!==v) invalid(`${field} must be an uppercase ISO3 code`); return v;
}
export function allowFields(v, keys, field) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) invalid(`${field} must be an object`);
  if (Object.keys(v).some(k=>!keys.includes(k))) invalid(`${field} contains an unsupported field`);
  return v;
}
export function purchaseOptions(v) {
  if (!Array.isArray(v) || v.length>50) invalid('selected_options must be a bounded array');
  return v.map(o=>{ allowFields(o,['name','label'],'selected_options'); return {name:purchaseText(o.name,'option name',200),label:purchaseText(o.label,'option label',200)}; });
}
export function parsePurchaseJson(v, field) { try { return JSON.parse(v); } catch { invalid(`${field} must be JSON`); } }

// Every persisted column has the same field validator on write and import.
const id=(v,f)=>{if (!isUlid(v)) invalid(`${f} must be a ULID`);return v;};
const en=values=>(v,f)=>validateEnum(v,values,f);
const bool=(v,f)=>{if (![0,1].includes(v)) invalid(`${f} must be 0 or 1`);return v;};
export const PURCHASE_FIELDS = {
  purchase_attempts: {
    id, state:en(PURCHASE_STATES), shop:purchaseShop, checkout_id:purchaseRef, continue_url:purchaseUrl,
    price_minor:purchaseMinor, delivery_minor:purchaseMinor, total_minor:purchaseMinor, currency:purchaseCurrency,
    address_country:(v,f)=>{if(typeof v!=='string'||! /^[A-Z]{2}$/.test(v)) invalid(`${f} must be ISO2`);return v;},
    provider_status:purchaseText, mode:en(['agent','handoff']), address_id:purchaseRef, address_label:purchaseText,
    delivery_option_id:purchaseRef, delivery_option_label:purchaseText, delivery_date:purchaseText,
    private_terms_digest:purchaseDigest, create_idempotency_key:purchaseUuid, update_idempotency_key:purchaseUuid, completion_idempotency_key:purchaseUuid,
    was_unresolved:bool, reason:purchaseText, completion_attempted_at:purchaseTimestamp, confirmed_at:purchaseTimestamp,
    created_at:purchaseTimestamp, updated_at:purchaseTimestamp,
  },
  purchase_attempt_lines: {
    id, attempt_id:id, item_id:id, candidate_id:id, product_id:purchaseRef, variant_id:purchaseRef, shop_line_id:purchaseRef,
    selected_options:purchaseOptions, condition:purchaseText, quantity:purchaseQuantity,
    observation_id:id, checked_at:purchaseTimestamp, price_minor:purchaseMinor, currency:purchaseCurrency,
    checkout_unit_minor:purchaseMinor, checkout_line_minor:purchaseMinor, attributable_total_minor:purchaseMinor,
    open:bool, created_at:purchaseTimestamp,
  },
  purchase_approvals: {
    id, attempt_id:id, checkout_id:purchaseRef, terms_digest:purchaseDigest, utterance:purchaseText,
    instrument_brand:purchaseText, instrument_last_digits:(v,f)=>{if(typeof v!=='string'||!/^\d{2,4}$/.test(v)) invalid(`${f} must be 2–4 returned digits`);return v;},
    instrument_description:purchaseText, acknowledge_currency_mismatch:bool, approved_at:purchaseTimestamp,
    voided_at:purchaseTimestamp, void_reason:purchaseText,
  },
  purchase_attempt_events: {
    id, attempt_id:id, kind:en(['prepared','updated','approved','voided','begin_completion','confirmed','unresolved','failed','expired','abandoned','closed_unresolved','note','recheck']),
    prior_state:en(PURCHASE_STATES), new_state:en(PURCHASE_STATES), checked_at:purchaseTimestamp, recorded_at:purchaseTimestamp,
    note:purchaseText, provider_status:purchaseText, error_category:purchaseText, provider_error_code:purchaseText,
    user_requested:bool, accept_duplicate_risk:bool, utterance:purchaseText,
  },
  order_references: {
    id, item_id:id, provider:purchaseRef, order_ref:purchaseRef, status:purchaseText, placed_at:purchaseRef,
    notes:purchaseText, created_at:purchaseTimestamp, updated_at:purchaseTimestamp, attempt_id:id, checkout_id:purchaseRef,
    shop:purchaseShop, paid_total_minor:purchaseMinor, currency:purchaseCurrency, permalink_url:purchaseUrl,
    confirmation_source:en(['complete','get']),
  },
};
export const PURCHASE_COLUMNS = Object.fromEntries(Object.entries(PURCHASE_FIELDS).map(([t,f])=>[t,Object.keys(f)]));
const REQUIRED = {
  purchase_attempts:['id','state','shop','mode','address_country','currency','create_idempotency_key','was_unresolved','created_at','updated_at'],
  purchase_attempt_lines:['id','attempt_id','item_id','candidate_id','product_id','variant_id','selected_options','quantity','checked_at','price_minor','currency','open','created_at'],
  purchase_approvals:['id','attempt_id','checkout_id','terms_digest','utterance','acknowledge_currency_mismatch','approved_at'],
  purchase_attempt_events:['id','attempt_id','kind','new_state','recorded_at','user_requested','accept_duplicate_risk'],
  order_references:['id','created_at','updated_at'],
};
export function validatePurchaseRow(table,row) {
  allowFields(row,PURCHASE_COLUMNS[table],table);
  for (const f of REQUIRED[table]) if (row[f]===undefined||row[f]===null) invalid(`${table}.${f} is required`);
  const legacyOrder=table==='order_references'&&row.attempt_id==null;
  for (const [f,validator] of Object.entries(PURCHASE_FIELDS[table])) if (row[f]!==null&&row[f]!==undefined) {
    if(legacyOrder&&['provider','order_ref','status','notes'].includes(f)&&row[f]==='') continue;
    if(legacyOrder&&['created_at','updated_at'].includes(f)) {
      const canonical=canonicalTimestamp(row[f]);if(!canonical)invalid(`order_references.${f} must be an ISO instant`);row[f]=canonical;
    } else row[f]=validator(row[f],`${table}.${f}`);
  }
  for (const f of ['price_minor','delivery_minor','total_minor','paid_total_minor']) if (row[f]!=null && row.currency==null) invalid(`${table}.currency is required with money`);
  if (table==='purchase_attempts' && ((row.update_idempotency_key!=null && row.update_idempotency_key===row.create_idempotency_key) || (row.completion_idempotency_key!=null && [row.create_idempotency_key,row.update_idempotency_key].includes(row.completion_idempotency_key)))) invalid('idempotency keys must identify distinct operations');
  if (table==='purchase_approvals' && !(row.instrument_description || (row.instrument_brand && row.instrument_last_digits))) invalid('instrument display is required');
  return row;
}
export function insertPurchaseRow(db,table,row) {
  validatePurchaseRow(table,row);
  const cols=Object.keys(row);
  db.prepare(`INSERT INTO ${table}(${cols.join(',')}) VALUES (${cols.map(()=>'?').join(',')})`).run(...cols.map(c=>c==='selected_options'?JSON.stringify(row[c]):row[c]));
}
export function purchaseTermsDigest(attempt,lines,instrument) {
  const tuple=[attempt.checkout_id,attempt.shop,
    [...lines].sort((a,b)=>(a.id<b.id?-1:a.id>b.id?1:0)).map(l=>[l.id,l.item_id,l.candidate_id,l.product_id,l.variant_id,l.shop_line_id??null,
      [...l.selected_options].sort((a,b)=>(a.name<b.name?-1:a.name>b.name?1:a.label<b.label?-1:a.label>b.label?1:0)).map(o=>[o.name,o.label]),l.condition??null,l.quantity,l.price_minor,l.currency,l.checkout_unit_minor??null,l.checkout_line_minor??null,l.attributable_total_minor??null]),
    attempt.price_minor,attempt.delivery_minor,attempt.total_minor,attempt.currency,attempt.address_country,attempt.address_id,
    attempt.delivery_option_id,attempt.delivery_date,attempt.private_terms_digest,
    instrument.instrument_brand??null,instrument.instrument_last_digits??null,instrument.instrument_description??null,Boolean(instrument.acknowledge_currency_mismatch)];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}
export function validApprovalFor(approval, now) {
  if (!approval || approval.voided_at) return false;
  const age=Date.parse(now)-Date.parse(approval.approved_at);
  return age>=0 && age<APPROVAL_TTL_MS;
}
