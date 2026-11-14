import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purchaseMinor, purchaseText, purchaseUuid, purchaseTimestamp } from '../src/purchase-records.mjs';
import { decimalToPurchaseMinor, catalogMinorText } from '../src/money.mjs';

test('purchase amounts use ISO exponents exactly and never round catalog text', () => {
  assert.equal(decimalToPurchaseMinor('12.34', 'GBP'), 1234n);
  assert.equal(decimalToPurchaseMinor('123.00', 'JPY'), 123n);
  assert.throws(() => decimalToPurchaseMinor('1.01', 'JPY'));
  assert.throws(() => decimalToPurchaseMinor('1', 'ZZZ'));
  assert.equal(catalogMinorText(1234, 'GBP'), '12.34');
  assert.equal(catalogMinorText(1000, 'KWD'), '1.00');
  assert.throws(() => catalogMinorText(1001, 'KWD'), /unsupported.*manual/i);
  for (const value of [-1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1, '1e3']) assert.throws(() => purchaseMinor(value));
  assert.equal(purchaseMinor('0'), 0);
  assert.throws(() => purchaseUuid('not-a-uuid'));
  assert.throws(() => purchaseTimestamp('2026-01-01'));
});

test('human prose rejects bounded Luhn PANs and credentials without rejecting order numbers', () => {
  for (const value of ['Use 4111111111111111', 'Use 4111-1111-1111-1111', 'Use 378282246310005', 'token=private', 'Bearer private', 'card 4111 1111 1111 1111 12/29', '4111111111111111-12/29', '41111111111111111229', '4111-1111-1111-1111-123', '4111 1111 1111 1111 123']) {
    assert.throws(() => purchaseText(value, 'note'), /note/);
  }
  for (const value of ['Order 123-1234567-1234567', 'Reference 9999999999999999', 'Card ending 1234', 'Saucepan: 24cm', 'Japan: Tokyo store']) assert.equal(purchaseText(value), value);
});
