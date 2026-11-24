// Test-only model of the documented agent workflow. No Shop executable exists here.
import fs from 'node:fs';
import { catalogMinorText } from '../../src/money.mjs';
import { purchaseTermsDigest } from '../../src/purchase-records.mjs';
import { privateTermsDigest } from '../../references/private-terms-digest.mjs';
import { NOW } from './purchase-session.mjs';
export function fixture(name) {return JSON.parse(fs.readFileSync(new URL(`../fixtures/shop/${name}.json`,import.meta.url),'utf8'));}
const amount=(totals,type)=>totals?.find(t=>t.type===type)?.amount;
export class Workflow {
  constructor(session,ledger=[]) {this.s=session;this.ledger=ledger;this.offered=null;this.actions=[];this.messages=[];}
  show(id) {return this.s.ok(['purchase','show',id]).attempt;}
  preflight(title,candidate,{installed=true,capable=true,signedIn=true}={}) {
    if(!installed||!capable) {
      this.s.ok(['purchase','preflight',title,'--candidate',candidate.id,'--status','unsupported','--reason','Purchase assistance unavailable; use merchant link and report a manual purchase','--checked-at',NOW]);
      this.messages.push('Purchase assistance unavailable; manual-buy guidance');return 'manual';
    }
    if(!signedIn){this.actions.push({command:'shop account login',intent:'offer sign-in and pause purchase only'});return 'paused';}
    this.s.ok(['purchase','preflight',title,'--candidate',candidate.id,'--status','supported','--checked-at',NOW]);return 'supported';
  }
  refresh(title,candidate,response=fixture('catalog')) {
    const p=response.data.product,v=p.variant;
    this.actions.push({command:'shop catalog get',id:p.id,context:response.data.context,selected_options:v.selected_options});
    if(p.seller.domain!==candidate.seller||p.url!==candidate.link||v.availability!=='in_stock'||v.condition!==candidate.condition||!v.selected_options.some(o=>o.label===candidate.variant)) return {blocked:true};
    let price;try{price=catalogMinorText(v.price.amount,v.price.currency);}catch{
      this.s.ok(['purchase','preflight',title,'--candidate',candidate.id,'--status','unsupported','--reason','Unsupported exact catalog precision; use manual-buy guidance','--checked-at',NOW]);return {blocked:true};
    }
    const c=this.s.ok(['candidate','add',title,'--seller',candidate.seller,'--link',candidate.link,'--variant',candidate.variant,'--condition',candidate.condition,'--availability',v.availability,'--price-amount',price,'--price-currency',v.price.currency,'--checked-at',NOW,'--evidence','catalog',...(v.delivery?['--delivery-amount',catalogMinorText(v.delivery.amount,v.delivery.currency),'--delivery-currency',v.delivery.currency]:[])]).candidate;
    const changedTerms=candidate.price?.amount!==c.price?.amount||candidate.price?.currency!==c.price?.currency||JSON.stringify(candidate.delivery)!==JSON.stringify(c.delivery);
    return {changedTerms,candidate:c,product_id:p.id,variant_id:v.id,selected_options:v.selected_options,price_minor:v.price.amount,currency:v.price.currency};
  }
  reserve(title,fresh,{confirmChanged=false}={}) {
    if(fresh.changedTerms&&!confirmChanged)return {needsChangedTermsConfirmation:true};
    return this.s.ok(['purchase','prepare',title,'--candidate',fresh.candidate.id,'--shop',fresh.candidate.seller,'--product-id',fresh.product_id,'--variant-id',fresh.variant_id,'--checked-at',fresh.candidate.checked_at,'--observation-id',fresh.candidate.current_observation_id,'--price-minor',String(fresh.price_minor),'--currency',fresh.currency,'--country','GB',...fresh.selected_options.flatMap(o=>['--option',JSON.stringify(o)])]).attempt;
  }
  create(a,result=fixture('create-incomplete')) {
    // The exact persisted create key precedes the simulated external write.
    const stored=this.show(a.id);
    this.actions.push({command:'shop checkout create',arguments:{shop:a.shop,checkout:{context:{address_country:'GB',currency:a.currency},line_items:a.lines.map(l=>({item:{id:l.variant_id},quantity:l.quantity}))},meta:{'idempotency-key':stored.create_idempotency_key}}});
    if(!result.ok){this.messages.push('Create outcome unknown; retain keyed reservation and do not replace');return stored;}
    return this.record(a,result.data.checkout);
  }
  record(a,c) {
    const m=c.fulfillment.methods[0],g=m.groups?.[0],o=g?.options?.find(o=>o.id===g.selected_option_id);
    const args=['purchase','update',a.id,'--checkout-id',c.id,'--continue-url',c.continue_url,'--provider-status',c.status,'--mode',c.status==='requires_escalation'?'handoff':'agent','--currency',c.currency,'--price-minor',String(amount(c.totals,'subtotal')),'--total-minor',String(amount(c.totals,'total')),'--private-terms-digest',privateTermsDigest(c)];
    if(amount(c.totals,'delivery')!=null)args.push('--delivery-minor',String(amount(c.totals,'delivery')));else args.push('--clear-delivery');
    if(m.selected_destination_id)args.push('--address-id',m.selected_destination_id,'--address-label','Saved home');
    if(g?.selected_option_id)args.push('--delivery-option-id',g.selected_option_id,'--delivery-option-label',o.title);
    if(o?.delivery_date)args.push('--delivery-date',o.delivery_date);
    c.line_items.forEach((l,i)=>args.push('--line-update',JSON.stringify({id:a.lines[i].id,shop_line_id:l.id,quantity:l.quantity,checkout_unit_minor:l.item.price,checkout_line_minor:amount(l.totals,'total')})));
    this.messages.push(...c.messages.map(m=>m.content),c.continue_url);
    if(c.status==='requires_escalation')this.s.ok(['purchase','preflight',a.lines[0].item_id,'--candidate',a.lines[0].candidate_id,'--status','unsupported','--reason','Requires escalation; user finishes at the returned link','--checked-at',NOW]);
    this.offered=c.payment.instruments[0]; // Transient; never in wants args/output.
    return this.s.ok(args).attempt;
  }
  approve(a,utterance) {
    if(['ok','looks good'].includes(utterance.toLowerCase()))return {reask:true};
    const d=this.offered.display;
    return this.s.ok(['purchase','approve',a.id,'--utterance',utterance,'--instrument-brand',d.brand,'--instrument-last-digits',d.last_digits,'--instrument-description',d.description]).attempt;
  }
  complete(a,result=fixture('completed'),{crash=null,freshRead=fixture('get-ready')}={}) {
    // Model a fresh get of identical safe terms: independently hash the projection.
    const c=freshRead.data.checkout,m=c.fulfillment.methods[0],g=m.groups?.[0],o=g?.options?.find(o=>o.id===g.selected_option_id),display=c.payment.instruments[0].display;
    this.actions.push({command:'shop checkout get',id:a.checkout_id,shop:a.shop});
    const fresh={...a,checkout_id:c.id,price_minor:amount(c.totals,'subtotal'),total_minor:amount(c.totals,'total'),delivery_minor:amount(c.totals,'delivery')??null,currency:c.currency,address_id:m.selected_destination_id,delivery_option_id:g.selected_option_id,delivery_date:o?.delivery_date??null,private_terms_digest:privateTermsDigest(c)};
    const lines=a.lines.map((l,i)=>({...l,product_id:c.line_items[i].item.product_id,variant_id:c.line_items[i].item.id,shop_line_id:c.line_items[i].id,selected_options:c.line_items[i].item.selected_options,quantity:c.line_items[i].quantity,checkout_unit_minor:c.line_items[i].item.price,checkout_line_minor:amount(c.line_items[i].totals,'total')}));
    const digest=purchaseTermsDigest(fresh,lines,{instrument_brand:display.brand,instrument_last_digits:display.last_digits,instrument_description:display.description,acknowledge_currency_mismatch:a.approval.acknowledge_currency_mismatch});
    const r=this.s.call(['purchase','begin-completion',a.id,'--checkout-id',a.checkout_id,'--provider-status','ready_for_complete','--terms-digest',digest]);
    if(r.status!==0)return {refused:true};
    if(!this.offered){this.s.ok(['purchase','mark-unresolved',a.id,'--reason','Exact instrument object lost after begin-completion']);return {refused:true};}
    if(crash==='before_send')return {crashed:true};
    this.ledger.push({command:'shop checkout complete',checkout_id:a.checkout_id,meta:{'idempotency-key':r.json.data.attempt.completion_idempotency_key}});
    this.sentInstrument={...this.offered,selected:true};
    if(crash==='after_send')return {crashed:true};
    if(result.ok&&result.data.checkout.status==='completed'&&result.data.checkout.order){
      const c=result.data.checkout,o=c.order;
      return this.s.ok(['purchase','confirm',a.id,'--checkout-id',c.id,'--provider-status',c.status,'--order-id',o.id,'--source','complete','--paid-total-minor',String(o.total.amount),'--currency',o.total.currency,...(o.permalink_url?['--permalink-url',o.permalink_url]:[])]).attempt;
    }
    if(result.error?.synchronous_complete_refusal){
      return this.s.ok(['purchase',result.error.category==='complete_expired'?'expire':'fail',a.id,'--reason','Synchronous complete call refused','--evidence-category',result.error.category,'--provider-error-code',result.error.code]).attempt;
    }
    return this.s.ok(['purchase','mark-unresolved',a.id,'--reason','Completion result was not confirmed; outcome unknown']).attempt;
  }
  recheck(a,result,{userRequested=true,secondRead=null,orderSearch=null}={}) {
    if(!userRequested)return {paused:true};
    if(this.show(a.id).state==='completion_attempted')this.s.ok(['purchase','mark-unresolved',a.id,'--reason','Restarted after completion was recorded']);
    this.actions.push({command:'shop checkout get',id:a.checkout_id,shop:a.shop});
    if(!result.ok&&result.error.retryable&&secondRead){this.actions.push({command:'shop checkout get',id:a.checkout_id,shop:a.shop,retry:1});result=secondRead;}
    const c=result.data?.checkout;
    this.s.ok(['purchase','note',a.id,'--note','User-requested read of exact checkout','--checked-at',NOW,'--user-requested',...(c?['--provider-status',c.status]:['--error-category','transport'])]);
    if(orderSearch)this.actions.push({command:'shop order search',corroboration_only:true});
    if(c?.status==='completed'&&c.order){const o=c.order;return this.s.ok(['purchase','confirm',a.id,'--checkout-id',c.id,'--provider-status',c.status,'--order-id',o.id,'--source','get','--user-requested','--paid-total-minor',String(o.total.amount),'--currency',o.total.currency,...(o.permalink_url?['--permalink-url',o.permalink_url]:[])]).attempt;}
    return this.show(a.id);
  }
  abandonHandoff(a,result,{warnedDecision=false}={}) {
    this.actions.push({command:'shop checkout get',id:a.checkout_id,shop:a.shop});
    if(result.data?.checkout.status==='completed')return {offerManualRecord:true};
    if(!result.ok&&!warnedDecision)return {duplicateWarningRequired:true};
    return this.s.ok(['purchase','abandon',a.id,'--reason',warnedDecision?'User closes handoff after duplicate-charge warning':'User abandoned handoff after read']).attempt;
  }
}
