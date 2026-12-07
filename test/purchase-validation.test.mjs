import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  purchaseCurrency, purchaseMinor, purchaseShop, purchaseText, purchaseTimestamp,
  purchaseUrl, purchaseUuid, validPurchaseTransition, validatePurchaseRow,
} from '../src/purchase-records.mjs';
import { decimalToPurchaseMinor, catalogMinorText } from '../src/money.mjs';

test('purchase amounts use ISO exponents exactly and never round catalog text', () => {
  assert.equal(decimalToPurchaseMinor('12.34', 'GBP'), 1234n);
  assert.equal(decimalToPurchaseMinor('123.00', 'JPY'), 123n);
  assert.equal(decimalToPurchaseMinor('10.00', 'BHD'), 10000n);
  assert.throws(() => decimalToPurchaseMinor('1.01', 'JPY'));
  assert.throws(() => decimalToPurchaseMinor('1', 'ZZZ'));
  assert.equal(catalogMinorText(1234, 'GBP'), '12.34');
  assert.equal(catalogMinorText(1000, 'KWD'), '1.00');
  assert.throws(() => catalogMinorText(1001, 'KWD'), /unsupported.*manual/i);
  for (const value of [-1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1, '1e3']) assert.throws(() => purchaseMinor(value));
  assert.equal(purchaseMinor('0'), 0);
  assert.equal(purchaseCurrency('GBP'), 'GBP');
  assert.equal(purchaseCurrency('JPY'), 'JPY');
  assert.equal(purchaseCurrency('BHD'), 'BHD');
  assert.throws(() => purchaseCurrency('ZZZ'), /unsupported currency exponent/);
  assert.throws(() => purchaseUuid('not-a-uuid'));
  assert.throws(() => purchaseTimestamp('2026-01-01'));
  for (const badShop of ['foo..bar', 'foo.-bar.com', 'foo-.bar.com', 'localhost', `${'a'.repeat(64)}.example`]) {
    assert.throws(() => purchaseShop(badShop));
  }
  assert.equal(purchaseShop('shop.example.co.uk'), 'shop.example.co.uk');
  for (const badUrl of [' https://fixture.example/c', 'https://fixture.example/c ', 'javascript:alert(1)', 'https://u:p@fixture.example/c']) {
    assert.throws(() => purchaseUrl(badUrl));
  }
  assert.equal(validPurchaseTransition('toString', 'name', 'toString'), false);
  assert.equal(validPurchaseTransition('constructor', 'name', 'Object'), false);
});

test('human prose rejects bounded Luhn PANs, IBANs, CVVs, tokens and private addresses without rejecting order numbers', () => {
  for (const value of [
    'Use 4111111111111111', 'Use 4111-1111-1111-1111', 'Use 378282246310005',
    '3782 822463 10005', '3782-822463-10005', '3056 930902 5904', '3056-930902-5904',
    '4111.1111.1111.1111', '4111  1111  1111  1111', '4111\u00a01111\u00a01111\u00a01111',
    '-4111111111111111', 'card-4111-1111-1111-1111',
    'card 4111 1111 1111 1111 12/29', '4111111111111111-12/29', '41111111111111111229',
    '4111-1111-1111-1111-123', '4111 1111 1111 1111 123', '4111 1111 1111 11111229', '4111-1111-1111-1111123',
    '5018000000000009', '6200000000000005',
    'token=private', 'Bearer private', 'Authorization: Basic dXNlcjpwYXNz',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'CVV 123', 'cvc 4567', 'security code 890',
    'GB82WEST12345698765432', 'GB82 WEST 1234 5698 7654 32', 'DE89 3704 0044 0532 0130 00',
    'buyer@example.com', '7 Synthetic Address Sentinel Lane', '123 5th Avenue', '10 Downing Street',
    'Deliver to SW1A 0AA', 'Ship to New York, NY 10001',
  ]) {
    assert.throws(() => purchaseText(value, 'note'), /note/, `expected rejection for ${JSON.stringify(value)}`);
  }
  for (const value of [
    'Order 123-1234567-1234567', 'Reference 9999999999999999', 'Card ending 1234',
    'Saucepan: 24cm', 'Japan: Tokyo store', '42 Road Bike', '5th Avenue Perfume', '2 Way Zip Jacket',
  ]) {
    assert.equal(purchaseText(value), value);
  }

  // Tight address_label and instrument display screens.
  const baseAttempt = {
    id: '01ARZ3NDEKTSV4RRFFQ69G5FA1', state: 'prepared', shop: 'fixture.example', mode: 'agent',
    address_country: 'GB', currency: 'GBP', create_idempotency_key: '11111111-1111-4111-8111-111111111111',
    was_unresolved: 0, created_at: '2026-11-14T12:00:00.000Z', updated_at: '2026-11-14T12:00:00.000Z',
  };
  for (const badLabel of ['SW1A0AA', 'Home +44 20 7946 0000', '10001-1234', '7 Fiction Lane']) {
    assert.throws(() => validatePurchaseRow('purchase_attempts', { ...baseAttempt, address_label: badLabel }));
  }
  validatePurchaseRow('purchase_attempts', { ...baseAttempt, address_label: 'Saved home' });

  const baseApproval = {
    id: '01ARZ3NDEKTSV4RRFFQ69G5FA2', attempt_id: baseAttempt.id, checkout_id: 'chk-1',
    terms_digest: 'a'.repeat(64), utterance: 'Buy this coat now', acknowledge_currency_mismatch: 0,
    approved_at: '2026-11-14T12:00:00.000Z',
  };
  assert.throws(() => validatePurchaseRow('purchase_approvals', { ...baseApproval, instrument_description: 'Visa ending 1234 exp 12/29' }));
  validatePurchaseRow('purchase_approvals', { ...baseApproval, instrument_brand: 'Visa', instrument_last_digits: '1234', instrument_description: 'Chosen fixture card' });
});
