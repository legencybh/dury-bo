'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { amountInWords, fmt, round2 } = require('../src/lib/money');

test('amount in words', () => {
  assert.strictEqual(amountInWords(19130), 'RINGGIT MALAYSIA NINETEEN THOUSAND ONE HUNDRED AND THIRTY ONLY');
  assert.strictEqual(amountInWords(6870), 'RINGGIT MALAYSIA SIX THOUSAND EIGHT HUNDRED AND SEVENTY ONLY');
  assert.strictEqual(amountInWords(0), 'RINGGIT MALAYSIA ZERO ONLY');
  assert.strictEqual(amountInWords(1000), 'RINGGIT MALAYSIA ONE THOUSAND ONLY');
  assert.strictEqual(amountInWords(19030), 'RINGGIT MALAYSIA NINETEEN THOUSAND AND THIRTY ONLY');
  assert.strictEqual(amountInWords(1250.5), 'RINGGIT MALAYSIA ONE THOUSAND TWO HUNDRED AND FIFTY AND SEN FIFTY ONLY');
  assert.strictEqual(amountInWords(115), 'RINGGIT MALAYSIA ONE HUNDRED AND FIFTEEN ONLY');
  assert.strictEqual(amountInWords(1000000), 'RINGGIT MALAYSIA ONE MILLION ONLY');
  assert.strictEqual(amountInWords(73114.1), 'RINGGIT MALAYSIA SEVENTY THREE THOUSAND ONE HUNDRED AND FOURTEEN AND SEN TEN ONLY');
  assert.strictEqual(amountInWords(0.07), 'RINGGIT MALAYSIA ZERO AND SEN SEVEN ONLY');
});

test('rounding and formatting', () => {
  assert.strictEqual(round2(0.1 + 0.2), 0.3);
  assert.strictEqual(fmt(19130), '19,130.00');
});
