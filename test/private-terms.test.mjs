import {test} from 'node:test';
import assert from 'node:assert/strict';
import { privateTermsDigest } from '../references/private-terms-digest.mjs';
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
