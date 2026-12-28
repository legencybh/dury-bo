const test = require('node:test');
const assert = require('node:assert');
const ET = require('../src/lib/eventtime');

test('event time pickers: stored text round-trips', () => {
  assert.strictEqual(ET.toText('20:30', '21:30'), '8:30pm - 9:30pm');
  assert.strictEqual(ET.toText('12:00', ''), '12:00pm');
  assert.strictEqual(ET.toText('', ''), '');
  assert.strictEqual(ET.label('00:30'), '12:30 AM');
  assert.deepStrictEqual(ET.parse('8:30pm - 9:30pm'), { start: '20:30', end: '21:30' });
  assert.deepStrictEqual(ET.parse('3pm'), { start: '15:00', end: '' });
  assert.strictEqual(ET.parse('Lunch time'), null, 'free text stays as it was');
});
