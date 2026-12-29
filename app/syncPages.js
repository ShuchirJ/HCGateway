// Paged reading from Health Connect and batched sending to the server.
//
// Pure module: no React Native imports, so it runs under plain Node
// (`node --test app/syncPages.test.js`). App.js injects the real `readRecords`
// and the real HTTP call.

const MAX_BATCH_SIZE = 250; // hard ceiling on records per request
const DEFAULT_PAGE_SIZE = 1000; // the library's own default page size
const MAX_ATTEMPTS = 3; // tries per request, the first one included
const RETRY_DELAY_MS = 1000; // wait before the 2nd try; doubles for the 3rd

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const asError = (err) => (err instanceof Error ? err : new Error(String(err)));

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
const syncType = async ({
  recordType,
  timeRangeFilter,
  readRecords,
  sendBatch,
  pageSize = DEFAULT_PAGE_SIZE,
  batchSize = MAX_BATCH_SIZE,
  maxAttempts = MAX_ATTEMPTS,
  retryDelayMs = RETRY_DELAY_MS,
  sleep = defaultSleep,
  log = console.log,
  onRead = () => {},
  onSent = () => {},
}) => {
  const size = Math.max(1, Math.min(batchSize, MAX_BATCH_SIZE));
  const result = { recordType, read: 0, sent: 0, error: null };
  let pageToken;

  try {
    do {
      const options = { timeRangeFilter, pageSize };
      if (pageToken) options.pageToken = pageToken;

      const page = await readRecords(recordType, options);
      const records = (page && page.records) || [];
      result.read += records.length;
      onRead(records.length);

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
    result.error = asError(err);
    log(`[sync] ${recordType}: stopped after ${result.sent}/${result.read} records: ${result.error.message}`);
  }

  return result;
};

// Syncs every type in order. One type failing never stops the others.
// `onProgress({ read, sent })` is called with running totals across all types.
const syncAll = async ({ recordTypes, onProgress = () => {}, ...options }) => {
  const totals = { read: 0, sent: 0 };
  const results = [];

  for (const recordType of recordTypes) {
    results.push(await syncType({
      ...options,
      recordType,
      onRead: (count) => { totals.read += count; if (count) onProgress({ ...totals }); },
      onSent: (count) => { totals.sent += count; onProgress({ ...totals }); },
    }));
  }

  return { ...totals, results };
};

module.exports = { syncAll, syncType, MAX_BATCH_SIZE, DEFAULT_PAGE_SIZE, MAX_ATTEMPTS };
