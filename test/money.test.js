'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { amountInWords, fmt, round2 } = require('../src/lib/money');

test('amount in words', () => {
  const W = (x) => 'RINGGIT MALAYSIA : ' + x + ' ONLY';
  assert.strictEqual(amountInWords(1777.55), W('ONE THOUSAND SEVEN HUNDRED SEVENTY SEVEN AND FIFTY FIVE CENTS'));
  assert.strictEqual(amountInWords(19130), W('NINETEEN THOUSAND ONE HUNDRED THIRTY'));
  assert.strictEqual(amountInWords(6870), W('SIX THOUSAND EIGHT HUNDRED SEVENTY'));
  assert.strictEqual(amountInWords(0), W('ZERO'));
  assert.strictEqual(amountInWords(1000), W('ONE THOUSAND'));
  assert.strictEqual(amountInWords(19030), W('NINETEEN THOUSAND THIRTY'));
  assert.strictEqual(amountInWords(1250.5), W('ONE THOUSAND TWO HUNDRED FIFTY AND FIFTY CENTS'));
  assert.strictEqual(amountInWords(115), W('ONE HUNDRED FIFTEEN'));
  assert.strictEqual(amountInWords(1000000), W('ONE MILLION'));
  assert.strictEqual(amountInWords(73114.1), W('SEVENTY THREE THOUSAND ONE HUNDRED FOURTEEN AND TEN CENTS'));
  assert.strictEqual(amountInWords(0.07), W('ZERO AND SEVEN CENTS'));
});

test('rounding and formatting', () => {
  assert.strictEqual(round2(0.1 + 0.2), 0.3);
  assert.strictEqual(fmt(19130), '19,130.00');
});
