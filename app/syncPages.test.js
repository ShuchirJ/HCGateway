// Run with: node --test app/syncPages.test.js
// Everything here is fake: no Health Connect, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { syncAll, syncType, MAX_BATCH_SIZE } = require('./syncPages');

const RANGE = { operator: 'between', startTime: '2026-12-01T00:00:00.000Z', endTime: '2026-12-29T00:00:00.000Z' };

const makeRecords = (type, from, count) =>
  Array.from({ length: count }, (_, k) => ({
    startTime: RANGE.startTime,
    endTime: RANGE.endTime,
    metadata: { id: `${type}-${from + k}` },
  }));

// Fake readRecords: `pagesByType[type]` is a list of page sizes. Each page but
// the last comes with a pageToken, exactly like react-native-health-connect.
const makeReader = (pagesByType, events = []) => {
  const calls = [];
  const readRecords = async (type, options) => {
    calls.push({ type, options });
    events.push(`read:${type}:${options.pageToken ?? 'first'}`);
    const sizes = pagesByType[type];
    if (sizes instanceof Error) throw sizes;
    const index = options.pageToken ? Number(options.pageToken.split('#')[1]) : 0;
    if (sizes[index] instanceof Error) throw sizes[index];
    const from = sizes.slice(0, index).reduce((a, b) => a + b, 0);
    return {
      records: makeRecords(type, from, sizes[index]),
      pageToken: index < sizes.length - 1 ? `${type}#${index + 1}` : null,
    };
  };
  return { readRecords, calls };
};

// Fake sender: stores what the "server" accepted. `failures` is a list of
// send-call numbers (1-based, counted across attempts) that must fail.
const makeSender = (failures = [], events = []) => {
  const received = {};
  const requests = [];
  let callNumber = 0;
  const sendBatch = async (type, batch) => {
    callNumber += 1;
    requests.push({ type, size: batch.length, callNumber });
    if (failures.includes(callNumber)) {
      events.push(`send-fail:${type}`);
      throw new Error(`fake network error on call ${callNumber}`);
    }
    events.push(`send:${type}:${batch.length}`);
    (received[type] ||= []).push(...batch.map((r) => r.metadata.id));
  };
  return { sendBatch, received, requests };
};

const quiet = { log: () => {}, sleep: async () => {} };
const expectedIds = (type, count) => Array.from({ length: count }, (_, k) => `${type}-${k}`);

test('three pages (1000, 1000, 437): all 2437 records arrive, in order, without duplicates', async () => {
  const { readRecords, calls } = makeReader({ Steps: [1000, 1000, 437] });
  const { sendBatch, received } = makeSender();

  const summary = await syncAll({ recordTypes: ['Steps'], timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(received.Steps.length, 2437);
  assert.deepEqual(received.Steps, expectedIds('Steps', 2437));
  assert.equal(new Set(received.Steps).size, 2437);
  assert.deepEqual(summary.results, [{ recordType: 'Steps', read: 2437, sent: 2437, error: null }]);
  assert.equal(summary.read, 2437);
  assert.equal(summary.sent, 2437);

  // The page token of each page is handed back to get the next one, and the
  // time range never changes between pages (Health Connect requires that).
  assert.deepEqual(calls.map((c) => c.options.pageToken), [undefined, 'Steps#1', 'Steps#2']);
  for (const call of calls) assert.deepEqual(call.options.timeRangeFilter, RANGE);
});

test('no request carries more than 250 records', async () => {
  const { readRecords } = makeReader({ Steps: [1000, 1000, 437] });
  const { sendBatch, requests } = makeSender();

  await syncAll({ recordTypes: ['Steps'], timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(MAX_BATCH_SIZE, 250);
  assert.ok(requests.every((r) => r.size > 0 && r.size <= 250));
  assert.deepEqual(requests.map((r) => r.size), [250, 250, 250, 250, 250, 250, 250, 250, 250, 187]);
});

test('a caller cannot raise the batch size above 250', async () => {
  const { readRecords } = makeReader({ Steps: [1000] });
  const { sendBatch, requests } = makeSender();

  await syncAll({ recordTypes: ['Steps'], timeRangeFilter: RANGE, readRecords, sendBatch, batchSize: 5000, ...quiet });

  assert.ok(requests.every((r) => r.size <= 250));
});

test('each page is sent before the next page is read', async () => {
  const events = [];
  const { readRecords } = makeReader({ Steps: [300, 100] }, events);
  const { sendBatch } = makeSender([], events);

  await syncAll({ recordTypes: ['Steps'], timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.deepEqual(events, [
    'read:Steps:first', 'send:Steps:250', 'send:Steps:50',
    'read:Steps:Steps#1', 'send:Steps:100',
  ]);
});

test('a send that fails twice and passes on the third attempt loses and duplicates nothing', async () => {
  const { readRecords } = makeReader({ HeartRate: [1000, 1000, 437] });
  // Calls 3 and 4 fail: the third batch goes through on its third attempt.
  const { sendBatch, received, requests } = makeSender([3, 4]);
  const waits = [];

  const summary = await syncAll({
    recordTypes: ['HeartRate'], timeRangeFilter: RANGE, readRecords, sendBatch,
    log: () => {}, sleep: async (ms) => { waits.push(ms); },
  });

  assert.deepEqual(received.HeartRate, expectedIds('HeartRate', 2437));
  assert.equal(new Set(received.HeartRate).size, 2437);
  assert.equal(requests.length, 12); // 10 batches + 2 failed attempts
  assert.equal(waits.length, 2);
  assert.ok(waits.every((ms) => ms > 0 && ms <= 5000));
  assert.deepEqual(summary.results, [{ recordType: 'HeartRate', read: 2437, sent: 2437, error: null }]);
});

test('a type whose readRecords throws does not stop the following types', async () => {
  const { readRecords } = makeReader({
    Steps: [300],
    HeartRate: new Error('no permission for HeartRate'),
    Speed: [1000, new Error('binder died on page 2')],
    Weight: [7],
  });
  const { sendBatch, received } = makeSender();
  const logged = [];

  const summary = await syncAll({
    recordTypes: ['Steps', 'HeartRate', 'Speed', 'Weight'], timeRangeFilter: RANGE, readRecords, sendBatch,
    log: (...args) => logged.push(args.join(' ')), sleep: async () => {},
  });

  assert.deepEqual(received.Steps, expectedIds('Steps', 300));
  assert.equal(received.HeartRate, undefined);
  assert.deepEqual(received.Speed, expectedIds('Speed', 1000)); // page 1 was already sent
  assert.deepEqual(received.Weight, expectedIds('Weight', 7));
  assert.deepEqual(summary.results.map((r) => [r.recordType, r.read, r.sent, r.error && r.error.message]), [
    ['Steps', 300, 300, null],
    ['HeartRate', 0, 0, 'no permission for HeartRate'],
    ['Speed', 1000, 1000, 'binder died on page 2'],
    ['Weight', 7, 7, null],
  ]);
  assert.ok(logged.some((line) => line.includes('HeartRate') && line.includes('no permission')));
});

test('a send that fails three times stops that type, logs the error and moves on', async () => {
  const events = [];
  const { readRecords } = makeReader({ Steps: [1000, 1000], Weight: [7] }, events);
  // Second batch fails on all three attempts.
  const { sendBatch, received, requests } = makeSender([2, 3, 4], events);
  const logged = [];

  const summary = await syncAll({
    recordTypes: ['Steps', 'Weight'], timeRangeFilter: RANGE, readRecords, sendBatch,
    log: (...args) => logged.push(args.join(' ')), sleep: async () => {},
  });

  assert.deepEqual(received.Steps, expectedIds('Steps', 250));
  assert.deepEqual(received.Weight, expectedIds('Weight', 7));
  assert.equal(requests.filter((r) => r.type === 'Steps').length, 4); // 1 ok + 3 attempts, no 4th
  assert.ok(!events.includes('read:Steps:Steps#1')); // no further pages for the failed type
  assert.equal(summary.results[0].sent, 250);
  assert.match(summary.results[0].error.message, /fake network error/);
  assert.equal(summary.results[1].error, null);
  assert.ok(logged.some((line) => line.includes('Steps') && line.includes('fake network error')));
});

test('progress callback counts records read and sent across types', async () => {
  const { readRecords } = makeReader({ Steps: [1000, 437], Weight: [7] });
  const { sendBatch } = makeSender();
  const progress = [];

  await syncAll({
    recordTypes: ['Steps', 'Weight'], timeRangeFilter: RANGE, readRecords, sendBatch,
    onProgress: (p) => progress.push({ ...p }), ...quiet,
  });

  assert.deepEqual(progress.at(-1), { read: 1444, sent: 1444 });
  for (let k = 1; k < progress.length; k++) {
    assert.ok(progress[k].sent >= progress[k - 1].sent && progress[k].read >= progress[k - 1].read);
    assert.ok(progress[k].sent <= progress[k].read);
  }
  assert.ok(progress.some((p) => p.read === 1000 && p.sent === 250));
});

test('an empty type sends nothing, and a repeated page token cannot loop forever', async () => {
  const { sendBatch, requests } = makeSender();
  const empty = await syncType({
    recordType: 'Vo2Max', timeRangeFilter: RANGE, sendBatch, ...quiet,
    readRecords: async () => ({ records: [], pageToken: null }),
  });
  assert.deepEqual(empty, { recordType: 'Vo2Max', read: 0, sent: 0, error: null });
  assert.equal(requests.length, 0);

  let reads = 0;
  const stuck = await syncType({
    recordType: 'Steps', timeRangeFilter: RANGE, sendBatch, ...quiet,
    readRecords: async () => { reads += 1; return { records: makeRecords('Steps', 0, 2), pageToken: 'same' }; },
  });
  assert.equal(reads, 2);
  assert.match(stuck.error.message, /page token/i);
});
