// Run with: node --test app/syncPages.test.js
// Everything here is fake: no Health Connect, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { syncAll, syncType, rememberUnreadable, MAX_BATCH_SIZE } = require('./syncPages');

const RANGE = { operator: 'between', startTime: '2026-12-01T00:00:00.000Z', endTime: '2026-12-29T00:00:00.000Z' };
const OPEN_RANGE = { operator: 'after', startTime: RANGE.startTime };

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
  assert.deepEqual(summary.results, [{ recordType: 'Steps', read: 2437, sent: 2437, skipped: [], error: null }]);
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
  assert.deepEqual(summary.results, [{ recordType: 'HeartRate', read: 2437, sent: 2437, skipped: [], error: null }]);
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

  // Neither error is a rejected record, so one failed read stops the type.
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
  assert.deepEqual(empty, { recordType: 'Vo2Max', read: 0, sent: 0, skipped: [], error: null });
  assert.equal(requests.length, 0);

  let reads = 0;
  const stuck = await syncType({
    recordType: 'Steps', timeRangeFilter: RANGE, sendBatch, ...quiet,
    readRecords: async () => { reads += 1; return { records: makeRecords('Steps', 0, 2), pageToken: 'same' }; },
  });
  assert.equal(reads, 2);
  assert.match(stuck.error.message, /page token/i);
});

// ---------------------------------------------------------------------------
// Unreadable records. The Android client validates every record of a page and
// rejects the whole page when one fails, so one bad record used to hide every
// later record of its type.

// Fake Health Connect that honours the time range and pages by offset. A page
// holding a record whose id is in `unreadable` throws; `failOnCalls` lists
// read-call numbers (1-based) that fail whatever they ask for. Errors carry
// the library's `code`; a rejected record is ARGUMENT_VALIDATION_ERROR.
const REJECTED = 'ARGUMENT_VALIDATION_ERROR';
const makeStore = (records, { unreadable = [], failOnCalls = [], failAfterCall = Infinity, message = 'startTime must be before endTime.', code = REJECTED } = {}) => {
  const calls = [];
  const stats = { failed: 0 };
  const fail = () => { stats.failed += 1; return Object.assign(new Error(message), { code }); };
  const readRecords = async (type, { timeRangeFilter, pageSize, pageToken }) => {
    calls.push({ type, timeRangeFilter, pageSize, pageToken });
    if (failOnCalls.includes(calls.length) || calls.length > failAfterCall) throw fail();
    const from = Date.parse(timeRangeFilter.startTime);
    const to = Date.parse(timeRangeFilter.endTime);
    const inRange = records.filter((r) => Date.parse(r.startTime) >= from && Date.parse(r.startTime) < to);
    const offset = pageToken ? Number(pageToken) : 0;
    const page = inRange.slice(offset, offset + pageSize);
    if (page.some((r) => unreadable.includes(r.metadata.id))) throw fail();
    return { records: page, pageToken: offset + pageSize < inRange.length ? String(offset + pageSize) : null };
  };
  return { readRecords, calls, stats };
};

// `count` step records, 97.003 s apart, each 30 s long, starting one hour into RANGE.
const FIRST_MS = Date.parse(RANGE.startTime) + 3600000;
const stepAt = (k, id = `Steps-${k}`) => ({
  startTime: new Date(FIRST_MS + k * 97003).toISOString(),
  endTime: new Date(FIRST_MS + k * 97003 + 30000).toISOString(),
  count: 10,
  metadata: { id },
});
const makeSteps = (count) => Array.from({ length: count }, (_, k) => stepAt(k));
const sorted = (ids) => [...new Set(ids)].sort();

test('one unreadable record on page 4 of 6: every other record still arrives', async () => {
  const records = makeSteps(5500);
  const { readRecords, calls } = makeStore(records, { unreadable: ['Steps-3333'] });
  const { sendBatch, received } = makeSender();
  const logged = [];

  const result = await syncType({
    recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch,
    log: (...args) => logged.push(args.join(' ')), sleep: async () => {},
  });

  assert.equal(result.error, null);
  assert.deepEqual(sorted(received.Steps), sorted(expectedIds('Steps', 5500).filter((id) => id !== 'Steps-3333')));
  assert.equal(result.skipped.length, 1);
  const bad = Date.parse(records[3333].startTime);
  assert.ok(Date.parse(result.skipped[0].from) <= bad && bad < Date.parse(result.skipped[0].to));
  assert.ok(Date.parse(result.skipped[0].to) - Date.parse(result.skipped[0].from) <= 1);
  assert.match(result.skipped[0].message, /startTime must be before endTime/);
  assert.ok(calls.length < 120, `took ${calls.length} reads`);
  assert.ok(logged.some((line) => line.includes('Steps') && line.includes('skipped') && line.includes('startTime must be before endTime')));
});

test('a record rejected once and gone on the next read loses nothing and skips nothing', async () => {
  const { readRecords } = makeStore(makeSteps(2437), { failOnCalls: [2] });
  const { sendBatch, received } = makeSender();

  const result = await syncType({ recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(result.error, null);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(sorted(received.Steps), sorted(expectedIds('Steps', 2437)));
});

test('unreadable records at the very start, in the middle and at the very end', async () => {
  const bad = ['Steps-0', 'Steps-1200', 'Steps-2499'];
  const { readRecords } = makeStore(makeSteps(2500), { unreadable: bad });
  const { sendBatch, received } = makeSender();

  const result = await syncType({ recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(result.error, null);
  assert.equal(result.skipped.length, 3);
  assert.deepEqual(sorted(received.Steps), sorted(expectedIds('Steps', 2500).filter((id) => !bad.includes(id))));
});

test('only the millisecond of the unreadable record is given up', async () => {
  const records = makeSteps(300);
  // A twin that starts in the same millisecond as the bad record, and a
  // neighbour one millisecond later.
  const twin = stepAt(150, 'Steps-twin');
  const neighbour = { ...stepAt(150, 'Steps-neighbour'), startTime: new Date(Date.parse(records[150].startTime) + 1).toISOString() };
  records.splice(151, 0, twin, neighbour);
  const { readRecords } = makeStore(records, { unreadable: ['Steps-150'] });
  const { sendBatch, received } = makeSender();

  const result = await syncType({ recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(result.error, null);
  assert.equal(result.skipped.length, 1);
  assert.ok(received.Steps.includes('Steps-neighbour'));
  assert.ok(!received.Steps.includes('Steps-twin'));
  assert.ok(!received.Steps.includes('Steps-150'));
  assert.equal(sorted(received.Steps).length, 300 - 1 + 1);
});

test('a type whose every read is rejected as invalid gives up after three reads', async () => {
  const { readRecords, calls } = makeStore(makeSteps(50), { failAfterCall: 0, message: 'bad argument' });
  const { sendBatch, requests } = makeSender();

  const result = await syncType({ recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(calls.length, 3);
  assert.match(result.error.message, /bad argument/);
  assert.deepEqual(result.skipped, []);
  assert.equal(requests.length, 0);
});

test('a type without permission stops after one read', async () => {
  const { readRecords, calls } = makeStore(makeSteps(50), { failAfterCall: 0, message: 'no permission for Steps', code: 'PERMISSION_ERROR' });
  const { sendBatch, requests } = makeSender();

  const result = await syncType({ recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(calls.length, 1);
  assert.match(result.error.message, /no permission for Steps/);
  assert.deepEqual(result.skipped, []);
  assert.equal(requests.length, 0);
});

test('rejections that start everywhere stop at the failed-read budget', async () => {
  const { readRecords, calls } = makeStore(makeSteps(2500), { failAfterCall: 1, message: 'count must not be less than 1, currently 0.' });
  const { sendBatch, received } = makeSender();

  const result = await syncType({
    recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, maxFailedReads: 25, ...quiet,
  });

  assert.equal(calls.length, 1 + 25);
  assert.match(result.error.message, /25 failed reads/);
  assert.match(result.error.message, /count must not be less than 1/);
  assert.deepEqual(sorted(received.Steps), sorted(expectedIds('Steps', 1000))); // page 1 was already sent
});

test('a read refused for quota is never narrowed: one failed read and the type stops', async () => {
  const { readRecords, calls } = makeStore(makeSteps(2500), {
    failAfterCall: 1, message: 'API call quota exceeded, availableQuota: 0.0 requested: 1', code: 'SERVICE_UNAVAILABLE',
  });
  const { sendBatch, received } = makeSender();

  const result = await syncType({ recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(calls.length, 2);
  assert.match(result.error.message, /quota exceeded/);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(sorted(received.Steps), sorted(expectedIds('Steps', 1000))); // page 1 was already sent
});

test('a range that is not "between" two times is never narrowed', async () => {
  const { readRecords, calls } = makeStore(makeSteps(50), { failAfterCall: 0, message: 'boom' });
  const { sendBatch } = makeSender();

  const result = await syncType({ recordType: 'Steps', timeRangeFilter: OPEN_RANGE, readRecords, sendBatch, ...quiet });

  assert.equal(calls.length, 1);
  assert.match(result.error.message, /boom/);
});

// ---------------------------------------------------------------------------
// Remembering unreadable instants, so the next sync reads around them instead
// of paying the failed reads again (Health Connect counts every read call).

const windowAt = (record) => ({
  from: record.startTime,
  to: new Date(Date.parse(record.startTime) + 1).toISOString(),
});

test('known unreadable instants are read around without a single failed read', async () => {
  const records = makeSteps(2500);
  const bad = ['Steps-700', 'Steps-701', 'Steps-1900'];
  const known = bad.map((id) => windowAt(records[Number(id.split('-')[1])]));
  const { readRecords, calls, stats } = makeStore(records, { unreadable: bad });
  const { sendBatch, received } = makeSender();

  const result = await syncType({
    recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, knownUnreadable: known, ...quiet,
  });

  assert.equal(result.error, null);
  assert.equal(stats.failed, 0);
  assert.deepEqual(result.skipped, []); // nothing new was found
  assert.deepEqual(sorted(received.Steps), sorted(expectedIds('Steps', 2500).filter((id) => !bad.includes(id))));
  assert.equal(new Set(received.Steps).size, received.Steps.length); // nothing read twice
  assert.ok(calls.length <= 8, `took ${calls.length} reads`);
});

test('a new unreadable record is still found when others are already known', async () => {
  const records = makeSteps(2500);
  const { readRecords } = makeStore(records, { unreadable: ['Steps-700', 'Steps-1900'] });
  const { sendBatch, received } = makeSender();

  const result = await syncType({
    recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, knownUnreadable: [windowAt(records[700])], ...quiet,
  });

  assert.equal(result.error, null);
  assert.deepEqual(result.skipped.map((w) => w.from), [records[1900].startTime]);
  assert.deepEqual(sorted(received.Steps), sorted(expectedIds('Steps', 2500).filter((id) => id !== 'Steps-700' && id !== 'Steps-1900')));
});

test('stored windows that are outside the range, too wide or garbage change nothing', async () => {
  const records = makeSteps(1500);
  const { readRecords, calls } = makeStore(records);
  const { sendBatch, received } = makeSender();
  const junk = [
    { from: '2026-10-01T00:00:00.000Z', to: '2026-10-01T00:00:00.001Z' }, // before the range
    { from: '2027-02-01T00:00:00.000Z', to: '2027-02-01T00:00:00.001Z' }, // after the range
    { from: '2026-12-02T00:00:00.000Z', to: '2026-12-20T00:00:00.000Z' }, // far too wide to be one record
    { from: 'yesterday', to: 'today' }, null, 7, 'x', { from: records[10].startTime },
  ];

  const result = await syncType({
    recordType: 'Steps', timeRangeFilter: RANGE, readRecords, sendBatch, knownUnreadable: junk, ...quiet,
  });

  assert.equal(result.error, null);
  assert.deepEqual(received.Steps, expectedIds('Steps', 1500));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].timeRangeFilter, RANGE); // the caller's own filter, untouched

  for (const bogus of [null, 'x', 7, { from: 'a', to: 'b' }]) {
    const again = makeStore(records);
    const out = makeSender();
    const r = await syncType({
      recordType: 'Steps', timeRangeFilter: RANGE, readRecords: again.readRecords, sendBatch: out.sendBatch, knownUnreadable: bogus, ...quiet,
    });
    assert.equal(r.error, null);
    assert.equal(out.received.Steps.length, 1500);
  }
});

test('syncAll hands each type its own known instants and counts the read calls', async () => {
  const records = makeSteps(1500);
  const { readRecords: readSteps, calls, stats } = makeStore(records, { unreadable: ['Steps-400'] });
  const weightCalls = [];
  const readRecords = async (type, options) => {
    if (type === 'Steps') return readSteps(type, options);
    weightCalls.push(options);
    return { records: [], pageToken: null };
  };
  const { sendBatch, received } = makeSender();

  const summary = await syncAll({
    recordTypes: ['Steps', 'Weight'], timeRangeFilter: RANGE, readRecords, sendBatch,
    knownUnreadable: { Steps: [windowAt(records[400])] }, ...quiet,
  });

  assert.equal(stats.failed, 0);
  assert.equal(summary.results[0].error, null);
  assert.equal(received.Steps.length, 1499);
  // Weight has nothing known, so it is read once, with the caller's own filter.
  assert.equal(weightCalls.length, 1);
  assert.deepEqual(weightCalls[0].timeRangeFilter, RANGE);
  assert.equal(summary.reads, calls.length + 1);
  assert.equal(summary.failedReads, 0);

  const unknown = makeStore(records, { unreadable: ['Steps-400'] });
  const second = await syncAll({
    recordTypes: ['Steps'], timeRangeFilter: RANGE, readRecords: unknown.readRecords, sendBatch: makeSender().sendBatch, ...quiet,
  });
  assert.equal(second.reads, unknown.calls.length);
  assert.equal(second.failedReads, unknown.stats.failed);
  assert.ok(second.failedReads > 0);
});

test('rememberUnreadable merges new windows, drops old ones and survives garbage', () => {
  const nowMs = Date.parse('2026-12-29T06:00:00.000Z');
  const w = (iso) => ({ from: iso, to: new Date(Date.parse(iso) + 1).toISOString() });
  const stored = {
    Steps: [w('2026-12-10T08:00:00.000Z'), w('2026-11-01T10:00:00.000Z'), { from: 'junk', to: 'junk' }],
    Distance: [w('2026-10-01T00:00:00.000Z')], // too old: the whole type goes
    Weight: 'not a list',
  };
  const results = [
    { recordType: 'Steps', skipped: [
      { ...w('2026-12-15T12:00:00.000Z'), message: 'count must not be less than 1, currently 0.' },
      { ...w('2026-12-10T08:00:00.000Z'), message: 'again' }, // already known
    ] },
    { recordType: 'HeartRate', skipped: [] },
    { recordType: 'Speed', skipped: [{ ...w('2026-12-20T16:00:00.000Z'), message: 'x' }] },
    null,
  ];

  const next = rememberUnreadable(stored, results, { nowMs });

  assert.deepEqual(next, {
    Steps: [w('2026-12-10T08:00:00.000Z'), w('2026-12-15T12:00:00.000Z')],
    Speed: [w('2026-12-20T16:00:00.000Z')],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(next)), next);

  for (const bogus of [undefined, null, 'x', 7, []]) {
    assert.deepEqual(rememberUnreadable(bogus, [], { nowMs }), {});
    assert.deepEqual(rememberUnreadable(bogus, results, { nowMs }), {
      Steps: [w('2026-12-10T08:00:00.000Z'), w('2026-12-15T12:00:00.000Z')],
      Speed: [w('2026-12-20T16:00:00.000Z')],
    });
  }
  assert.deepEqual(rememberUnreadable(stored, undefined, { nowMs }), { Steps: [w('2026-12-10T08:00:00.000Z')] });
});

test('rememberUnreadable keeps only the newest windows of a type', () => {
  const nowMs = Date.parse('2026-12-29T06:00:00.000Z');
  const skipped = Array.from({ length: 260 }, (_, k) => {
    const ms = nowMs - (k + 1) * 60000;
    return { from: new Date(ms).toISOString(), to: new Date(ms + 1).toISOString() };
  });

  const next = rememberUnreadable({}, [{ recordType: 'Steps', skipped }], { nowMs });

  assert.equal(next.Steps.length, 200);
  assert.equal(next.Steps.at(-1).from, new Date(nowMs - 60000).toISOString());
});
