// Paged reading from Health Connect and batched sending to the server.
//
// Pure module: no React Native imports, so it runs under plain Node
// (`node --test app/syncPages.test.js`). App.js injects the real `readRecords`
// and the real HTTP call.

const MAX_BATCH_SIZE = 250; // hard ceiling on records per request
const DEFAULT_PAGE_SIZE = 1000; // the library's own default page size
const MAX_ATTEMPTS = 3; // tries per request, the first one included
const RETRY_DELAY_MS = 1000; // wait before the 2nd try; doubles for the 3rd
const MIN_WINDOW_MS = 1; // a time window this short that still cannot be read is skipped
const MAX_FAILED_READS = 300; // failed reads tolerated per type in one sync
// react-native-health-connect's code for an IllegalArgumentException, which is
// what the Android client throws when a stored record fails its validation.
// Quota, permission and binder errors carry other codes and are never narrowed.
const RECORD_REJECTED = 'ARGUMENT_VALIDATION_ERROR';
const MAX_KNOWN_WINDOW_MS = 1000; // a remembered window wider than this is not one record
const KEEP_UNREADABLE_MS = 35 * 24 * 60 * 60 * 1000; // a little over the 30-day sync range
const MAX_REMEMBERED = 200; // remembered windows per type, newest kept

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const asError = (err) => (err instanceof Error ? err : new Error(String(err)));

const toIso = (ms) => new Date(ms).toISOString();

// The { startMs, endMs } of a "between" filter, or null for any other filter.
const windowOf = (filter) => {
  if (!filter || filter.operator !== 'between') return null;
  const startMs = Date.parse(filter.startTime);
  const endMs = Date.parse(filter.endTime);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? { startMs, endMs } : null;
};

// The usable { startMs, endMs } windows out of a stored list, oldest first.
// Anything else in the list (or a list that is not one) is ignored.
const knownWindows = (list) => (Array.isArray(list) ? list : [])
  .map((w) => ({ startMs: Date.parse(w && w.from), endMs: Date.parse(w && w.to) }))
  .filter((w) => Number.isFinite(w.startMs) && Number.isFinite(w.endMs)
    && w.endMs > w.startMs && w.endMs - w.startMs <= MAX_KNOWN_WINDOW_MS)
  .sort((a, b) => a.startMs - b.startMs);

const startMsOf = (record) => {
  const ms = Date.parse((record && (record.startTime || record.time)) || '');
  return Number.isFinite(ms) ? ms : null;
};

// Sends one batch, trying up to `maxAttempts` times. A batch is only counted
// as sent once `sendBatch` resolves, so a retry re-sends the same records and
// never skips or double-counts any.
const sendWithRetry = async ({ recordType, batch, sendBatch, maxAttempts, retryDelayMs, sleep, log }) => {
  for (let attempt = 1; ; attempt++) {
    try {
      await sendBatch(recordType, batch);
      return;
    } catch (err) {
      if (attempt >= maxAttempts) throw asError(err);
      log(`[sync] ${recordType}: request failed (attempt ${attempt}/${maxAttempts}), retrying: ${asError(err).message}`);
      await sleep(retryDelayMs * 2 ** (attempt - 1));
    }
  }
};

// Syncs one record type: reads a page, sends it in batches, then asks for the
// next page, until the library returns no pageToken. Never throws; a failure
// stops this type and comes back in `error`.
//
// Health Connect rejects a whole page when one stored record fails the Android
// client's validation, which used to hide every later record of the type. So a
// failed read of a "between" range does not stop the type: the range is read
// again from the last record that arrived and then halved until the failure is
// pinned to a window of `minWindowMs`, which is skipped and listed in
// `skipped`. The server stores records by id, so the few records this reads
// twice are harmless (`read` and `sent` count them twice).
//
// Every read call counts against Health Connect's quota, so only a rejected
// record (RECORD_REJECTED) is narrowed, and the windows in `knownUnreadable`
// (found by earlier syncs, see `rememberUnreadable`) are read around from the
// start instead of being found again.
const syncType = async ({
  recordType,
  timeRangeFilter,
  readRecords,
  sendBatch,
  pageSize = DEFAULT_PAGE_SIZE,
  batchSize = MAX_BATCH_SIZE,
  maxAttempts = MAX_ATTEMPTS,
  retryDelayMs = RETRY_DELAY_MS,
  minWindowMs = MIN_WINDOW_MS,
  maxFailedReads = MAX_FAILED_READS,
  knownUnreadable = [],
  sleep = defaultSleep,
  log = console.log,
  onRead = () => {},
  onSent = () => {},
  onReadCall = () => {},
}) => {
  const size = Math.max(1, Math.min(batchSize, MAX_BATCH_SIZE));
  const result = { recordType, read: 0, sent: 0, skipped: [], error: null };
  const readFailures = new WeakSet();
  const narrowed = (startMs, endMs) => ({
    filter: { ...timeRangeFilter, startTime: toIso(startMs), endTime: toIso(endMs) },
    startMs,
    endMs,
  });
  // Windows still to read: the caller's own filter, untouched, unless known
  // unreadable windows fall inside it; then the stretches between them.
  const whole = windowOf(timeRangeFilter);
  const pending = [];
  let cursorMs = whole ? whole.startMs : null;
  for (const known of whole ? knownWindows(knownUnreadable) : []) {
    if (known.endMs <= cursorMs || known.startMs >= whole.endMs) continue;
    if (known.startMs > cursorMs) pending.push(narrowed(cursorMs, known.startMs));
    cursorMs = known.endMs;
  }
  if (!whole || cursorMs === whole.startMs) pending.push({ filter: timeRangeFilter, ...whole });
  else if (cursorMs < whole.endMs) pending.push(narrowed(cursorMs, whole.endMs));
  let goodReads = 0;
  let failedReads = 0;

  try {
    while (pending.length) {
      const current = pending.shift();
      let reachedMs = null; // start of the last record read in this window
      let pageToken;

      try {
        do {
          const options = { timeRangeFilter: current.filter, pageSize };
          if (pageToken) options.pageToken = pageToken;

          let page;
          try {
            page = await readRecords(recordType, options);
          } catch (err) {
            const failure = asError(err);
            readFailures.add(failure);
            onReadCall(false);
            throw failure;
          }
          goodReads += 1;
          onReadCall(true);
          const records = (page && page.records) || [];
          result.read += records.length;
          onRead(records.length);
          if (records.length) reachedMs = startMsOf(records[records.length - 1]) ?? reachedMs;

          for (let start = 0; start < records.length; start += size) {
            const batch = records.slice(start, start + size);
            await sendWithRetry({ recordType, batch, sendBatch, maxAttempts, retryDelayMs, sleep, log });
            result.sent += batch.length;
            onSent(batch.length);
          }

          const nextToken = (page && page.pageToken) || undefined;
          if (nextToken && nextToken === pageToken) {
            throw new Error('the same page token came back twice');
          }
          pageToken = nextToken;
        } while (pageToken);
      } catch (err) {
        // Only a rejected record, in a range with two ends, can be narrowed.
        if (!readFailures.has(err) || current.startMs === undefined || err.code !== RECORD_REJECTED) throw err;
        failedReads += 1;
        // Whole range and both halves failed with nothing ever read: this is
        // not one bad record (the request itself is invalid, for instance).
        if (!goodReads && failedReads >= 3) throw err;
        if (failedReads >= maxFailedReads) {
          throw new Error(`gave up after ${failedReads} failed reads: ${err.message}`);
        }
        if (failedReads === 1) log(`[sync] ${recordType}: a read failed, narrowing the time range: ${err.message}`);

        const { startMs, endMs } = current;
        if (reachedMs !== null && reachedMs > startMs && reachedMs < endMs) {
          pending.push(narrowed(reachedMs, endMs));
        } else if (endMs - startMs <= minWindowMs) {
          result.skipped.push({ from: toIso(startMs), to: toIso(endMs), message: err.message });
          log(`[sync] ${recordType}: skipped unreadable records between ${toIso(startMs)} and ${toIso(endMs)}: ${err.message}`);
        } else {
          const midMs = startMs + Math.floor((endMs - startMs) / 2);
          pending.push(narrowed(startMs, midMs), narrowed(midMs, endMs));
        }
      }
    }
  } catch (err) {
    result.error = asError(err);
    log(`[sync] ${recordType}: stopped after ${result.sent}/${result.read} records: ${result.error.message}`);
  }

  if (result.skipped.length) {
    log(`[sync] ${recordType}: ${result.skipped.length} unreadable window(s) skipped, ${failedReads} failed reads`);
  }

  return result;
};

// Syncs every type in order. One type failing never stops the others.
// `onProgress({ read, sent })` is called with running totals across all types.
// `knownUnreadable` maps a record type to its remembered windows. The summary
// also counts the read calls made (`reads`) and how many failed (`failedReads`).
const syncAll = async ({ recordTypes, onProgress = () => {}, knownUnreadable, ...options }) => {
  const totals = { read: 0, sent: 0 };
  const calls = { reads: 0, failedReads: 0 };
  const known = knownUnreadable && typeof knownUnreadable === 'object' ? knownUnreadable : {};
  const results = [];

  for (const recordType of recordTypes) {
    results.push(await syncType({
      ...options,
      recordType,
      knownUnreadable: known[recordType],
      onRead: (count) => { totals.read += count; if (count) onProgress({ ...totals }); },
      onSent: (count) => { totals.sent += count; onProgress({ ...totals }); },
      onReadCall: (ok) => { calls.reads += 1; if (!ok) calls.failedReads += 1; },
    }));
  }

  return { ...totals, ...calls, results };
};

// What to store after a sync: the windows already remembered plus the ones the
// sync just skipped, as { [recordType]: [{ from, to }] }. Windows older than
// `keepMs` are dropped, and whatever in `stored` is not a window is ignored.
const rememberUnreadable = (stored, results, { nowMs = Date.now(), keepMs = KEEP_UNREADABLE_MS } = {}) => {
  const byType = {};
  const add = (recordType, list) => {
    for (const { startMs, endMs } of knownWindows(list)) {
      if (endMs < nowMs - keepMs) continue;
      (byType[recordType] ||= new Map()).set(startMs, { from: toIso(startMs), to: toIso(endMs) });
    }
  };

  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [recordType, list] of Object.entries(stored)) add(recordType, list);
  }
  for (const result of Array.isArray(results) ? results : []) {
    if (result && result.recordType) add(result.recordType, result.skipped);
  }

  const out = {};
  for (const [recordType, windows] of Object.entries(byType)) {
    out[recordType] = [...windows.entries()].sort((a, b) => a[0] - b[0]).map(([, w]) => w).slice(-MAX_REMEMBERED);
  }
  return out;
};

module.exports = { syncAll, syncType, rememberUnreadable, MAX_BATCH_SIZE, DEFAULT_PAGE_SIZE, MAX_ATTEMPTS };
