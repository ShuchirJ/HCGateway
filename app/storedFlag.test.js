const test = require('node:test');
const assert = require('node:assert/strict');
const { storedFlag } = require('./storedFlag');

test('a stored "true" comes back from get() as the boolean true', () => {
  assert.equal(storedFlag(true, false), true);
});

test('a stored "false" comes back from get() as the boolean false', () => {
  assert.equal(storedFlag(false, true), false);
});

test('the strings are accepted too', () => {
  assert.equal(storedFlag('true', false), true);
  assert.equal(storedFlag('false', true), false);
});

test('a key that was never stored keeps the default', () => {
  assert.equal(storedFlag(undefined, true), true);
  assert.equal(storedFlag(null, true), true);
  assert.equal(storedFlag(undefined, false), false);
});

test('anything else keeps the default', () => {
  assert.equal(storedFlag('yes', true), true);
  assert.equal(storedFlag(1, false), false);
});
