const test = require('node:test');
const assert = require('node:assert');
const { refreshFailureEndsSession } = require('./session');

test('a network error keeps the session', () => {
  const err = new Error('Network Error');
  assert.strictEqual(refreshFailureEndsSession(err), false);
});

test('a timeout keeps the session', () => {
  const err = Object.assign(new Error('timeout of 0ms exceeded'), { code: 'ECONNABORTED' });
  assert.strictEqual(refreshFailureEndsSession(err), false);
});

test('a server error keeps the session', () => {
  const err = Object.assign(new Error('Request failed with status code 502'), { response: { status: 502 } });
  assert.strictEqual(refreshFailureEndsSession(err), false);
});

test('the server refusing the refresh token ends the session', () => {
  const err = Object.assign(new Error('Request failed with status code 403'), { response: { status: 403 } });
  assert.strictEqual(refreshFailureEndsSession(err), true);
});

test('a malformed refresh request ends the session', () => {
  const err = Object.assign(new Error('Request failed with status code 400'), { response: { status: 400 } });
  assert.strictEqual(refreshFailureEndsSession(err), true);
});

test('no error object keeps the session', () => {
  assert.strictEqual(refreshFailureEndsSession(undefined), false);
});
