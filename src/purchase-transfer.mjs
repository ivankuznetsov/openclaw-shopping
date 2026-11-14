import { invalid, canonicalTimestamp, isValidDate } from './validate.mjs';
import { isUlid } from './ids.mjs';
import { PURCHASE_COLUMNS, PURCHASE_TABLES, allowFields, insertPurchaseRow, isOpenPurchase, purchaseTimestamp, purchaseTermsDigest, validatePurchaseRow } from './purchase-records.mjs';

const children={lines:'purchase_attempt_lines',approvals:'purchase_approvals',events:'purchase_attempt_events'};
export function exportPurchases(db,data) {
  data.purchase_attempts=db.prepare('SELECT * FROM purchase_attempts ORDER BY created_at,id').all().map(a=>({
    ...a,
    lines:db.prepare('SELECT * FROM purchase_attempt_lines WHERE attempt_id=? ORDER BY created_at,id').all(a.id).map(l=>{const {open,...rest}=l;return {...rest,selected_options:JSON.parse(l.selected_options)};}),
    approvals:db.prepare('SELECT * FROM purchase_approvals WHERE attempt_id=? ORDER BY approved_at,rowid').all(a.id),
    // As with decisions, insertion order breaks equal-clock ties in history.
    events:db.prepare('SELECT * FROM purchase_attempt_events WHERE attempt_id=? ORDER BY recorded_at,rowid').all(a.id),
  }));
  data.order_references=db.prepare('SELECT * FROM order_references ORDER BY created_at,id').all();
}
function array(v,field) {if(!Array.isArray(v)) invalid(`${field} must be an array`);return v;}
function checkTimeOrder(start,end,field) {if(start!=null&&end!=null&&start>end) invalid(`${field} timestamp order is invalid`);}
function checkEvents(a) {
  let state=null,attemptedAt=null,confirmedAt=null,wasUnresolved=false,lastTime=a.created_at;
  let requestedCompletedRead=false,beginCount=0;
  for(const e of a.events) {
    if(e.attempt_id!==a.id||e.prior_state!==state) invalid('purchase event parent or prior state is inconsistent');
    checkTimeOrder(lastTime,e.recorded_at,'purchase event');lastTime=e.recorded_at;
    if(e.checked_at) checkTimeOrder(e.checked_at,e.recorded_at,'purchase recheck');
    const old=state,newState=e.new_state;
    let allowed=false;
    switch(e.kind){
      case 'prepared': allowed=old===null&&newState==='prepared';break;
      case 'updated': allowed=['prepared','approved'].includes(old)&&newState==='prepared';break;
      case 'approved': allowed=['prepared','approved'].includes(old)&&newState==='approved';break;
      case 'voided': allowed=old==='approved'&&newState==='prepared';break;
      case 'begin_completion':
        allowed=old==='approved'&&newState==='completion_attempted'&&e.provider_status==='ready_for_complete';attemptedAt=e.recorded_at;beginCount++;break;
      case 'unresolved': allowed=old==='completion_attempted'&&newState==='unresolved';wasUnresolved=true;break;
      case 'confirmed':
        allowed=['completion_attempted','unresolved'].includes(old)&&newState==='confirmed'&&e.provider_status==='completed'&&(old!=='unresolved'||(e.user_requested===1&&requestedCompletedRead));confirmedAt=e.recorded_at;break;
      case 'failed':case 'expired':
        allowed=['prepared','approved'].includes(old)&&newState===e.kind;
        if(old==='completion_attempted') allowed=newState===e.kind&&!!e.provider_error_code&&(e.kind==='expired'?e.error_category==='complete_expired':['complete_declined','complete_validation_refused'].includes(e.error_category));
        break;
      case 'abandoned': allowed=['prepared','approved'].includes(old)&&newState==='abandoned';break;
      case 'closed_unresolved': allowed=old==='unresolved'&&newState==='abandoned'&&e.accept_duplicate_risk===1&&!!e.utterance;break;
      case 'note':case 'recheck': allowed=old!==null&&newState===old;
        if(e.kind==='recheck') {allowed=allowed&&!!e.checked_at;if(e.user_requested===1)requestedCompletedRead=e.provider_status==='completed'&&e.checked_at>=attemptedAt;}
        break;
    }
    if(!allowed) invalid('purchase event history has an invalid transition or evidence');
    if(!['note','recheck'].includes(e.kind)) checkTimeOrder(e.recorded_at,a.updated_at,'purchase update');
    state=newState;
  }
  if(state!==a.state||beginCount>1||(a.completion_attempted_at??null)!==attemptedAt||(a.confirmed_at??null)!==confirmedAt||Boolean(a.was_unresolved)!==wasUnresolved) invalid('purchase state/timestamps disagree with event history');
}
export function validatePurchaseDocument(data) {
  for(const t of Object.values(children)) if(data[t]!==undefined) invalid('purchase children must be nested in their attempt');
  const items=new Map((data.items??[]).map(r=>[r.id,r])),candidates=new Map((data.candidate_offers??[]).map(r=>[r.id,r]));
  const ids=new Map(PURCHASE_TABLES.map(t=>[t,new Set()])),attempts=new Map(),openItems=new Set(),checkouts=new Set();
  const validateUnique=(t,r)=>{
    validatePurchaseRow(t,r);
    if(ids.get(t).has(r.id)) invalid(`${t} has a duplicate id`);ids.get(t).add(r.id);
  };
  for(const a of array(data.purchase_attempts??[],'purchase_attempts')) {
    allowFields(a,[...PURCHASE_COLUMNS.purchase_attempts,...Object.keys(children)],'purchase_attempts');
    const {lines,approvals,events,...row}=a;validateUnique('purchase_attempts',row);Object.assign(a,row);
    checkTimeOrder(a.created_at,a.updated_at,'purchase attempt');
    if(a.checkout_id){const key=JSON.stringify([a.shop,a.checkout_id]);if(checkouts.has(key))invalid('duplicate merchant checkout');checkouts.add(key);}
    attempts.set(a.id,a);
    for(const e of array(events,'purchase events'))validateUnique('purchase_attempt_events',e);
    if(!array(lines,'purchase lines').length)invalid('purchase attempt needs member lines');
    const members=new Set();
    for(const l of lines){
      allowFields(l,PURCHASE_COLUMNS.purchase_attempt_lines,'purchase_attempt_lines');
      if(l.open!==undefined&&![0,1,false,true].includes(l.open))invalid('purchase line open flag is invalid');
      l.open=isOpenPurchase(a.state)?1:0;
      validateUnique('purchase_attempt_lines',l);
      const item=items.get(l.item_id),c=candidates.get(l.candidate_id);
      if(l.attempt_id!==a.id||!item||!c||c.item_id!==item.id||members.has(item.id)) invalid('purchase line ownership or membership is invalid');
      members.add(item.id);
      if(l.open){if(openItems.has(item.id))invalid('item has multiple open purchase attempts');openItems.add(item.id);if(item.status==='purchased'||item.purchase)invalid('open purchase member cannot be purchased');}
      checkTimeOrder(l.checked_at,a.created_at,'purchase catalog baseline');checkTimeOrder(a.created_at,l.created_at,'purchase line');
      if(!isUlid(l.observation_id))invalid('purchase observation identity is required');
    }
    for(const p of array(approvals,'purchase approvals')){
      validateUnique('purchase_approvals',p);
      if(p.attempt_id!==a.id||p.checkout_id!==a.checkout_id)invalid('purchase approval checkout or parent is inconsistent');
      checkTimeOrder(a.created_at,p.approved_at,'purchase approval');
      if((p.voided_at==null)!==(p.void_reason==null))invalid('purchase approval void metadata must be paired');
      checkTimeOrder(p.approved_at,p.voided_at,'purchase approval void');
      const e=events?.find(e=>e.kind==='approved'&&e.recorded_at===p.approved_at);
      if(!e)invalid('purchase approval lacks a recorded approval event');
    }
    const live=approvals.filter(p=>!p.voided_at);
    if(live.length>1)invalid('multiple unvoided purchase approvals');
    if(['approved','completion_attempted','unresolved'].includes(a.state)&&live.length!==1)invalid('purchase state needs its original approval');
    if(['prepared','failed','abandoned','expired'].includes(a.state)&&live.length)invalid('purchase state has an unvoided approval');
    if(['approved','completion_attempted','unresolved','confirmed'].includes(a.state) && (a.mode!=='agent'||!a.checkout_id||a.total_minor==null||a.price_minor==null||!a.private_terms_digest||!a.address_id||a.lines.some(l=>!l.shop_line_id||l.checkout_unit_minor==null||l.checkout_line_minor==null))) invalid('purchase approval/completion terms are incomplete');
    if(a.events.filter(e=>e.kind==='approved').length!==approvals.length)invalid('approval history disagrees with approval events');
    if(live.length && purchaseTermsDigest(a,lines,live[0])!==live[0].terms_digest)invalid('purchase approval terms digest is inconsistent');
    checkEvents(a);
    if(a.completion_attempted_at){
      if(a.mode!=='agent'||!a.checkout_id||!approvals.length)invalid('completion evidence is incomplete');
      const approval=approvals.filter(p=>p.approved_at<=a.completion_attempted_at&&(!p.voided_at||p.voided_at>=a.completion_attempted_at)).at(-1);
      if(!approval||Date.parse(a.completion_attempted_at)-Date.parse(approval.approved_at)>=900000)invalid('completion lacks a valid original approval');
    }
  }
  const refsByAttempt=new Map();
  for(const r of array(data.order_references??[],'order_references')){
    validateUnique('order_references',r);
    if(r.item_id!=null&&!items.has(r.item_id))invalid('order reference item is absent');
    if(!r.attempt_id){
      if(r.placed_at!=null&&!canonicalTimestamp(r.placed_at)&&!isValidDate(r.placed_at))invalid('legacy order placed_at is invalid');
      if(['checkout_id','shop','paid_total_minor','currency','permalink_url','confirmation_source'].some(f=>r[f]!=null))invalid('legacy order has unproven purchase fields');
      continue;
    }
    const a=attempts.get(r.attempt_id),item=items.get(r.item_id);
    if(!a||a.state!=='confirmed'||!a.lines.some(l=>l.item_id===r.item_id)||r.provider!=='shop'||r.status!=='confirmed'||r.checkout_id!==a.checkout_id||r.shop!==a.shop||!r.order_ref||r.placed_at!==a.confirmed_at||!['complete','get'].includes(r.confirmation_source))invalid('confirmed order reference proof is inconsistent');
    if(!item||(item.status!=='purchased'&&!(item.status==='archived'&&item.purchase)))invalid('confirmed provider member must retain purchased status');
    purchaseTimestamp(r.placed_at,'confirmed_at');
    if(a.was_unresolved&&r.confirmation_source!=='get')invalid('unresolved order confirmation needs get evidence');
    const event=a.events.find(e=>e.kind==='confirmed');
    if((r.confirmation_source==='get')!==(event.user_requested===1))invalid('order source disagrees with confirmation event');
    const refs=refsByAttempt.get(a.id)??[];
    if(refs.some(x=>x.item_id===r.item_id))invalid('duplicate order reference member');
    if(refs.length&&['order_ref','checkout_id','shop','paid_total_minor','currency','permalink_url','confirmation_source','placed_at'].some(f=>(refs[0][f]??null)!==(r[f]??null)))invalid('shared checkout order references disagree');
    refs.push(r);refsByAttempt.set(a.id,refs);
  }
  for(const a of attempts.values()) if(a.state==='confirmed'&&(refsByAttempt.get(a.id)??[]).length!==a.lines.length)invalid('confirmed attempt lacks an order reference for every member');
}
export function importPurchases(db,data) {
  for(const a of data.purchase_attempts??[]){
    const {lines,approvals,events,...row}=a;insertPurchaseRow(db,'purchase_attempts',row);
    for(const [name,table] of Object.entries(children))for(const r of a[name])insertPurchaseRow(db,table,r);
  }
  for(const r of data.order_references??[])insertPurchaseRow(db,'order_references',r);
}
export function purchaseCollectionCounts(data) {
  return {purchase_attempts:(data.purchase_attempts??[]).length,purchase_attempt_lines:(data.purchase_attempts??[]).reduce((n,a)=>n+a.lines.length,0),purchase_approvals:(data.purchase_attempts??[]).reduce((n,a)=>n+a.approvals.length,0),purchase_attempt_events:(data.purchase_attempts??[]).reduce((n,a)=>n+a.events.length,0),order_references:(data.order_references??[]).length};
}
