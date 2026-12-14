'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createTrainingService } = require('../src/server.js');

function memoryCache(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { get: (date) => values.get(date) || null, set: (date, value) => values.set(date, value) };
}

test('service merges concurrent same-date misses into one fetch', async () => {
  const calls = [];
  const service = createTrainingService({
    cache: memoryCache(),
    client: { async fetchDay(date) { calls.push(date); return { records: ['id: merge-1 train_time: 2026-08-01 08:00 name: Press'] }; } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 1000
  });
  const [first, second] = await Promise.all([
    service.getTrainingDay({ date: '2026-08-01' }),
    service.getTrainingDay({ date: '2026-08-01' })
  ]);
  assert.equal(calls.length, 1);
  assert.equal(first.records[0].id, 'merge-1');
  assert.deepEqual(second.records, first.records);
});

test('service scopes cache entries to the credential active for each request', async () => {
  const factories = [];
  const stores = new Map();
  const credentials = ['SYNTHETIC_ACCOUNT_A', 'SYNTHETIC_ACCOUNT_B'];
  const service = createTrainingService({
    cacheFactory: async (credential) => {
      factories.push(credential);
      if (!stores.has(credential)) stores.set(credential, memoryCache());
      return stores.get(credential);
    },
    credentialProvider: async () => credentials.shift(),
    client: { async fetchDay(date, credential) { return { records: [`id: ${credential === 'SYNTHETIC_ACCOUNT_A' ? 'account-a' : 'account-b'} train_time: ${date} 08:00 name: Press`] }; } },
    now: () => 1000
  });

  const first = await service.getTrainingDay({ date: '2026-08-01' });
  const second = await service.getTrainingDay({ date: '2026-08-01' });

  assert.equal(first.records[0].id, 'account-a');
  assert.equal(second.records[0].id, 'account-b');
  assert.deepEqual(factories, ['SYNTHETIC_ACCOUNT_A', 'SYNTHETIC_ACCOUNT_B']);
});

test('service does not merge concurrent same-date misses from distinct accounts', async () => {
  const credentials = ['SYNTHETIC_ACCOUNT_A', 'SYNTHETIC_ACCOUNT_B'];
  const calls = [];
  const service = createTrainingService({
    cacheFactory: async () => memoryCache(),
    credentialProvider: async () => credentials.shift(),
    client: { async fetchDay(date, credential) { calls.push(`${credential}:${date}`); return { records: [] }; } },
    now: () => 1000
  });

  await Promise.all([
    service.getTrainingDay({ date: '2026-08-01' }),
    service.getTrainingDay({ date: '2026-08-01' })
  ]);

  assert.deepEqual(calls.sort(), ['SYNTHETIC_ACCOUNT_A:2026-08-01', 'SYNTHETIC_ACCOUNT_B:2026-08-01']);
});

test('service creates one cache for concurrent requests from the same account', async () => {
  let factoryCalls = 0;
  let releaseFactory;
  const factoryWait = new Promise((resolve) => { releaseFactory = resolve; });
  const service = createTrainingService({
    cacheFactory: async () => { factoryCalls += 1; await factoryWait; return memoryCache(); },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay() { return { records: [] }; } },
    now: () => 1000
  });
  const first = service.getTrainingDay({ date: '2026-08-01' });
  const second = service.getTrainingDay({ date: '2026-08-01' });
  await new Promise((resolve) => setImmediate(resolve));
  releaseFactory();
  await Promise.all([first, second]);
  assert.equal(factoryCalls, 1);
});

test('day results expose fetched time and requested-date provenance on records', async () => {
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay() { return { records: ['id: trace-1 train_time: 2026-08-01 08:00 name: Press'] }; } },
    now: () => 123456
  });

  const result = await service.getTrainingDay({ date: '2026-08-01' });

  assert.equal(result.date, '2026-08-01');
  assert.equal(result.fetched_at, 123456);
  assert.equal(result.records[0].record_date, '2026-08-01');
  assert.equal(result.records[0].parse_status, 'complete');
  assert.match(result.records[0].raw_text, /^id: trace-1/);
});

test('day results never relabel a date-less record as the requested date', async () => {
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    client: { async fetchDay() { return { records: ['id: no-date train_time: 2026-08-01 08:00 name: Press'] }; } }
  });

  const result = await service.getTrainingDay({ date: '2026-08-02' });
  assert.deepEqual(result.records, []);
  assert.ok(result.warnings.some((warning) => warning.includes('cross_date_records_dropped')));
});

test('day fetch drops records with no trustworthy date', async () => {
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    client: { async fetchDay() { return { records: ['id: no-date,胸部训练,1.卧推,1组,60kg,10次'] }; } }
  });

  const result = await service.getTrainingDay({ date: '2026-08-02' });

  assert.deepEqual(result.records, []);
  assert.ok(result.warnings.some((warning) => warning.includes('cross_date_records_dropped')));
});

test('range results keep successful days grouped and return a partial result after one failure', async () => {
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: {
      async fetchDay(date) {
        if (date === '2026-08-02') throw Object.assign(new Error('offline'), { code: 'network_error' });
        return { records: [`id: range-${date} train_time: ${date} 08:00 name: Press`] };
      }
    },
    now: () => 123456
  });

  const result = await service.getTrainingRange({ start_date: '2026-08-01', end_date: '2026-08-02' });

  assert.deepEqual(result.dates, ['2026-08-01', '2026-08-02']);
  assert.equal(result.days.length, 1);
  assert.equal(result.days[0].date, '2026-08-01');
  assert.equal(result.days[0].fetched_at, 123456);
  assert.deepEqual(result.missing_dates, ['2026-08-02']);
  assert.equal(result.partial, true);
  assert.equal(result.records[0].record_date, '2026-08-01');
  assert.ok(result.warnings.some((warning) => warning.includes('2026-08-02')));
});

test('range operation snapshots one credential for every requested day', async () => {
  const credentials = ['SYNTHETIC_ACCOUNT_A', 'SYNTHETIC_ACCOUNT_B'];
  const calls = [];
  const service = createTrainingService({
    cacheFactory: async () => memoryCache(),
    credentialProvider: async () => credentials.shift(),
    client: { async fetchDay(date, credential) { calls.push(`${date}:${credential}`); return { records: [] }; } }
  });

  const result = await service.getTrainingRange({ start_date: '2026-08-01', end_date: '2026-08-02' });

  assert.equal(result.error, undefined);
  assert.deepEqual(calls, ['2026-08-01:SYNTHETIC_ACCOUNT_A', '2026-08-02:SYNTHETIC_ACCOUNT_A']);
  assert.deepEqual(credentials, ['SYNTHETIC_ACCOUNT_B']);
});

test('service rejects invalid dates and chunks annual ranges into safe requests', async () => {
  let calls = 0;
  const service = createTrainingService({ cache: memoryCache(), client: { async fetchDay() { calls += 1; return { records: [] }; } }, credentialProvider: async () => 'FAKE_TEST_CREDENTIAL' });
  assert.equal((await service.getTrainingDay({ date: '2026-02-30' })).error.code, 'invalid_date');
  const result = await service.getTrainingRange({ start_date: '2026-01-01', end_date: '2026-05-01' });
  assert.equal(result.error, undefined);
  assert.equal(result.dates.length, 121);
  assert.equal(calls, 121);
});

test('service rejects an unbounded multi-year request before making network calls', async () => {
  let calls = 0;
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    client: { async fetchDay() { calls += 1; return { records: [] }; } }
  });
  const result = await service.getTrainingRange({ start_date: '2010-01-01', end_date: '2026-08-01' });
  assert.equal(result.error.code, 'range_too_large');
  assert.equal(calls, 0);
});

test('failed refresh preserves and returns the existing valid cache entry', async () => {
  const service = createTrainingService({
    cache: memoryCache({ '2026-08-01': { fetched_at: 0, records: [{ id: 'cached-safe', record_date: '2026-08-01' }], warnings: [] } }),
    client: { async fetchDay() { throw Object.assign(new Error('offline'), { code: 'network_error' }); } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 100_000
  });
  const result = await service.getTrainingDay({ date: '2026-08-01', refresh: true });
  assert.equal(result.cache_hit, true);
  assert.equal(result.records[0].id, 'cached-safe');
  assert.ok(result.warnings.includes('refresh_failed_using_cache'));
});

test('refresh does not hide invalid credentials behind stale cache', async () => {
  const service = createTrainingService({
    cache: memoryCache({ '2026-08-01': { fetched_at: 0, records: [{ id: 'cached-safe', record_date: '2026-08-01' }], warnings: [] } }),
    client: { async fetchDay() { throw Object.assign(new Error('rejected'), { code: 'invalid_credentials' }); } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 100_000
  });
  const result = await service.getTrainingDay({ date: '2026-08-01', refresh: true });
  assert.equal(result.error.code, 'invalid_credentials');
  assert.equal(result.records, undefined);
});

test('MCP server registers read, preview, write, trend, and training DNA tools', () => {
  const { createMcpServer } = require('../src/server.js');
  const { server } = createMcpServer({ service: {
    getTrainingDay: async () => ({}),
    getTrainingRange: async () => ({}),
    getTrainingTrends: async () => ({}),
    getTrainingDNA: async () => ({}),
    previewTrainingUpsert: async () => ({}),
    upsertTrainingRecords: async () => ({})
  } });
  assert.deepEqual(Object.keys(server._registeredTools).sort(), [
    'xunji_extract_training_dna', 'xunji_get_training_day', 'xunji_get_training_range', 'xunji_get_training_trends',
    'xunji_preview_training_upsert', 'xunji_reconcile_training_upsert', 'xunji_upsert_training_records'
  ]);
});

test('service uses a lazily fingerprinted production cache before fetching', async () => {
  const cache = memoryCache({ '2026-08-01': { fetched_at: 1, records: [{ id: 'disk-cache', record_date: '2026-08-01' }], warnings: [] } });
  let fetches = 0;
  const service = createTrainingService({
    cacheFactory: async () => cache,
    client: { async fetchDay() { fetches += 1; return { records: [] }; } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 2
  });
  const result = await service.getTrainingDay({ date: '2026-08-01' });
  assert.equal(result.cache_hit, true);
  assert.equal(fetches, 0);
});

test('service re-filters Garmin records from a cache hit before model output', async () => {
  const service = createTrainingService({
    cache: memoryCache({ '2026-08-01': { fetched_at: 1, records: [{ id: 'tampered', record_date: '2026-08-01', data_source: 'GaRmIn' }, { id: 'safe', record_date: '2026-08-01', data_source: 'xunji' }], warnings: [] } }),
    client: { async fetchDay() { throw new Error('should not fetch'); } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 2
  });
  const result = await service.getTrainingDay({ date: '2026-08-01' });
  assert.deepEqual(result.records.map((record) => record.id), ['safe']);
});

test('service DNA extraction uses review-first evidence and keeps incomplete evidence below supported/high', async () => {
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    client: {
      async fetchDay(date) {
        return {
          records: [
            `id: bench-${date} train_time: ${date} 08:00 name: 卧推 3 sets x 8 reps weight: 60kg`,
            `id: bench-${date}-2 train_time: ${date} 08:00 name: 卧推 3 sets x 8 reps weight: 62.5kg`
          ]
        };
      }
    },
    now: () => 1000
  });

  const result = await service.getTrainingDNA({ start_date: '2026-08-01', end_date: '2026-08-02' });
  assert.equal(result.error, undefined);
  assert.notEqual(result.training_dna.dimensions.resistance_response.status, 'supported');
  assert.notEqual(result.training_dna.dimensions.resistance_response.confidence, 'high');
  assert.equal(result.training_dna.data_quality.raw_records_consumed, 0);
  assert.equal(result.range.records.length, 4);
});

test('refresh_today does not refresh a historical range end', async () => {
  const calls = [];
  const service = createTrainingService({
    cache: memoryCache({
      '2026-08-01': { fetched_at: 0, records: [], warnings: [] },
      '2026-08-02': { fetched_at: 0, records: [], warnings: [] }
    }),
    client: { async fetchDay(date) { calls.push(date); return { records: [] }; } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 100_000,
    today: () => '2026-08-03'
  });
  await service.getTrainingRange({ start_date: '2026-08-01', end_date: '2026-08-02', refresh_today: true });
  assert.deepEqual(calls, []);
});

test('refresh_today refreshes only the injected Asia Shanghai current date', async () => {
  const calls = [];
  const service = createTrainingService({
    cache: memoryCache({
      '2026-08-01': { fetched_at: 0, records: [], warnings: [] },
      '2026-08-02': { fetched_at: 0, records: [], warnings: [] }
    }),
    client: { async fetchDay(date) { calls.push(date); return { records: [] }; } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 100_000,
    today: () => '2026-08-02'
  });
  await service.getTrainingRange({ start_date: '2026-08-01', end_date: '2026-08-02', refresh_today: true });
  assert.deepEqual(calls, ['2026-08-02']);
});

test('refresh_today keeps the 90-second limit for the injected current date', async () => {
  let fetches = 0;
  const service = createTrainingService({
    cache: memoryCache({ '2026-08-02': { fetched_at: 99_950, records: [], warnings: [] } }),
    client: { async fetchDay() { fetches += 1; return { records: [] }; } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    now: () => 100_000,
    today: () => '2026-08-02'
  });
  const result = await service.getTrainingRange({ start_date: '2026-08-02', end_date: '2026-08-02', refresh_today: true });
  assert.equal(result.error.code, 'rate_limited');
  assert.equal(fetches, 0);
});

test('missing LocalAppData fails with cache_error instead of creating a relative cache', async () => {
  const service = createTrainingService({
    client: { async fetchDay() { throw new Error('should not fetch'); } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    localAppData: ''
  });
  const result = await service.getTrainingDay({ date: '2026-08-01' });
  assert.equal(result.error.code, 'cache_error');
});

test('cache read errors return cache_error without a network overwrite', async () => {
  let fetches = 0;
  const service = createTrainingService({
    cache: { async get() { throw Object.assign(new Error('corrupt'), { code: 'cache_error' }); }, async set() {} },
    client: { async fetchDay() { fetches += 1; return { records: [] }; } },
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL'
  });
  const result = await service.getTrainingDay({ date: '2026-08-01' });
  assert.equal(result.error.code, 'cache_error');
  assert.equal(fetches, 0);
});

test('service previews a same-day upsert without contacting the network', async () => {
  let calls = 0;
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async upsertRecords() { calls += 1; return { records: [] }; } }
  });
  const result = await service.previewTrainingUpsert({ records: ['2026-08-01,id:1,胸部训练'] });
  assert.equal(result.date, '2026-08-01');
  assert.equal(result.existing_ids, 1);
  assert.equal(calls, 0);
});

test('service refuses an unconfirmed write-back', async () => {
  let calls = 0;
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async upsertRecords() { calls += 1; return { records: [] }; } }
  });
  const result = await submitPreviewed(service, { records: ['2026-08-01,胸部训练'], confirm: false });
  assert.equal(result.error.code, 'writeback_not_confirmed');
  assert.equal(calls, 0);
});

test('service caches the server-normalized upsert response as the final result', async () => {
  let cached;
  const service = createTrainingService({
    cache: {
      async get() { return null; },
      async set(date, entry) { cached = { date, entry }; }
    },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async upsertRecords(records) {
      assert.deepEqual(records, ['2026-08-01,id:1,胸部训练']);
      return { records: ['2026-08-01,id:1,胸部训练,标准化'] };
    } },
    now: () => 456789
  });
  const result = await submitPreviewed(service, { records: ['2026-08-01,id:1,胸部训练'], confirm: true });
  assert.equal(result.date, '2026-08-01');
  assert.equal(result.records[0].raw_text, '2026-08-01,id:1,胸部训练,标准化');
  assert.equal(cached.date, '2026-08-01');
  assert.equal(cached.entry.fetched_at, 456789);
  assert.equal(cached.entry.records[0].raw_text, '2026-08-01,id:1,胸部训练,标准化');
});

test('service rejects a cross-date write-back response before caching it', async () => {
  let writes = 0;
  const service = createTrainingService({
    cache: { async get() { return null; }, async set() { writes += 1; } },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async upsertRecords() { return { records: ['2026-08-02,id:wrong,title'] }; } }
  });
  const result = await submitPreviewed(service, { records: ['2026-08-01,id:1,title'], confirm: true });
  assert.equal(result.error.code, 'writeback_unknown');
  assert.equal(writes, 0);
});

test('upsert never exposes Garmin rows even when the server returns them', async () => {
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'FAKE_TEST_CREDENTIAL',
    client: {
      async upsertRecords() {
        return { records: [
          '2026-08-01,id:safe,胸部训练,1.卧推,1组,60kg,10次,source:xunji',
          '2026-08-01,id:garmin,有氧,2.跑步,5km,source:Garmin'
        ] };
      }
    }
  });

  const result = await submitPreviewed(service, {
    records: ['2026-08-01,胸部训练,1.卧推,1组,60kg,10次'],
    confirm: true
  });

  assert.equal(result.error, undefined);
  assert.deepEqual(result.server_records.map((record) => record.id), ['safe']);
});

test('service rejects date-less write-back rows and never returns raw unsafe server records', async () => {
  let writes = 0;
  const service = createTrainingService({
    cache: { async get() { return null; }, async set() { writes += 1; } },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async upsertRecords() { return { records: ['id:missing-date,title'] }; } }
  });
  const result = await submitPreviewed(service, { records: ['2026-08-01,id:1,title'], confirm: true });
  assert.equal(result.error.code, 'writeback_unknown');
  assert.equal(writes, 0);
});

test('service returns trend metrics alongside the cached training range', async () => {
  const service = createTrainingService({
    cache: memoryCache(),
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay(date) { return { records: [`${date},id:${date},胸部训练,1组,60kg,10次,source:xunji`] }; } },
    now: () => 123456
  });
  const result = await service.getTrainingTrends({ start_date: '2026-08-01', end_date: '2026-08-02' });
  assert.equal(result.trends.training_days, 2);
  assert.equal(result.trends.record_count, 2);
  assert.equal(result.range.records[0].title, '胸部训练');
  assert.match(result.dashboard_html, /<!doctype html>/i);
  assert.ok(Array.isArray(result.visual_assets));
  assert.ok(result.visual_assets.some((asset) => asset.name === 'training-heatmap.svg'));
  assert.equal(result.trends.summary.data_quality.status, 'complete');
  assert.ok(Array.isArray(result.trends.guidance.actions));
});

test('service persists consented training DNA and returns an auditable diff', async () => {
  let artifact = null;
  const service = createTrainingService({
    cache: memoryCache(),
    dnaStore: { async get() { return artifact; }, async set(value) { artifact = value; } },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay(date) { return { records: [`${date},id:${date},卧推,1组,60kg,8次`] }; } },
    now: () => 123456
  });
  const first = await service.getTrainingDNA({ start_date: '2026-08-01', end_date: '2026-08-02', persist: true });
  assert.equal(first.training_dna.version, 1);
  assert.equal(first.training_dna.persisted, true);
  assert.equal(artifact.version, 1);
  const second = await service.getTrainingDNA({ start_date: '2026-08-01', end_date: '2026-08-02', persist: true });
  assert.equal(second.training_dna.version, 1);
  assert.equal(second.training_dna.previous_version, undefined);
  assert.deepEqual(second.training_dna.changes.changed_dimensions, []);
  assert.ok(Array.isArray(second.training_dna.changes.changed_dimensions));
});

test('separate consented review windows accumulate and an overlap supersedes old evidence', async () => {
  let artifact;
  const service = createTrainingService({ cache: memoryCache(),
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    dnaStore: { async get() { return artifact; }, async set(value) { artifact = value; } },
    client: { async fetchDay(date) {
      const load = 60 + Number(date.slice(-2));
      return { records: [`${date},id:${date},胸部训练,1.卧推,1组,${load}kg,8次,rir:2,source:xunji`] };
    } }
  });
  for (const [index, end] of [2, 4, 6].entries()) {
    const dna = (await service.getTrainingDNA({ start_date: `2026-08-0${end - 1}`, end_date: `2026-08-0${end}`, persist: true })).training_dna;
    assert.equal(dna.data_quality.windows_observed, index + 1);
    assert.equal(dna.dimensions.resistance_response.status, ['observed', 'candidate', 'validated'][index]);
  }
  const corrected = (await service.getTrainingDNA({ start_date: '2026-08-02', end_date: '2026-08-03', persist: true })).training_dna;
  assert.equal(corrected.data_quality.windows_observed, 2);
  assert.equal(corrected.dimensions.resistance_response.status, 'candidate');
});

test('range stops upstream authentication failures while retaining valid cached dates', async () => {
  const cache = memoryCache();
  await cache.set('2026-07-02', { fetched_at: Date.UTC(2026, 7, 1), records: [], warnings: [] });
  let requests = 0;
  const service = createTrainingService({ cache, credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    now: () => Date.UTC(2026, 7, 1),
    client: { async fetchDay() { requests++; throw Object.assign(new Error(), { code: 'invalid_credentials' }); } }
  });
  const answer = await service.getTrainingRange({ start_date: '2026-07-01', end_date: '2026-07-03' });
  assert.equal(requests, 1);
  assert.equal(answer.cache_hits, 1);
  assert.deepEqual(answer.missing_dates, ['2026-07-01', '2026-07-03']);
  assert.equal(answer.partial, true);
});

test('light trends return the same summary and guidance without records or rendering', async () => {
  const service = createTrainingService({ cache: memoryCache(), credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay(date) { return { records: [`${date},id:test,卧推,1.卧推,1组,60kg,8次,source:xunji`] }; } }
  });
  const params = { start_date: '2026-08-01', end_date: '2026-08-01' };
  const full = await service.getTrainingTrends(params);
  const summary = await service.getTrainingTrends({ ...params, detail: 'summary' });
  assert.deepEqual(summary.summary.totals, full.trends.summary.totals);
  assert.deepEqual(summary.guidance.actions, full.trends.guidance.actions);
  assert.equal(summary.range.records, undefined);
  assert.equal(summary.dashboard_html, undefined);
  assert.equal(summary.range.cache_hits, 1);
});

test('concurrent identical analyses keep the latest saved DNA version', async () => {
  let artifact = null;
  let saves = 0;
  const service = createTrainingService({
    cache: memoryCache(),
    dnaStore: { async get() { return artifact; }, async set(value) { saves += 1; artifact = value; } },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay(date) { return { records: [`${date},id:${date},卧推,1组,60kg,8次`] }; } }
  });
  const first = await service.getTrainingDNA({ start_date: '2026-08-01', end_date: '2026-08-01', persist: true });
  const changed = { start_date: '2026-08-01', end_date: '2026-08-02', persist: true };
  const [second, repeated] = await Promise.all([service.getTrainingDNA(changed), service.getTrainingDNA(changed)]);
  assert.deepEqual([first, second, repeated].map((result) => result.training_dna.version), [1, 2, 2]);
  assert.equal(repeated.training_dna.persisted, true);
  assert.equal(saves, 2);
  assert.deepEqual(artifact.history.map((entry) => entry.version), [1, 2]);
});

test('DNA analysis reads or saves the DNA store only with explicit consent', async () => {
  let gets = 0;
  let saves = 0;
  const service = createTrainingService({
    cache: memoryCache(),
    dnaStore: { async get() { gets += 1; return null; }, async set() { saves += 1; } },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay() { return { records: [] }; } }
  });
  const range = { start_date: '2026-08-01', end_date: '2026-08-01' };
  const provisional = await service.getTrainingDNA({ ...range, persist: false });
  assert.equal(provisional.training_dna.persisted, false);
  assert.equal(provisional.training_dna.version, null);
  assert.equal(gets, 0);
  assert.equal(saves, 0);
  assert.equal((await service.getTrainingDNA(range)).training_dna.persisted, false);
  assert.equal((await service.getTrainingDNA({ ...range, persist: true })).training_dna.persisted, true);
  assert.equal(saves, 1);
});

test('failed DNA save reports the older saved version and leaves the new result unversioned', async () => {
  let artifact;
  const service = createTrainingService({
    cache: memoryCache(),
    dnaStore: { async get() { return artifact; }, async set(value) { if (artifact) throw new Error('disk'); artifact = value; } },
    credentialProvider: async () => 'SYNTHETIC_ACCOUNT_A',
    client: { async fetchDay() { return { records: [] }; } }
  });
  await service.getTrainingDNA({ start_date: '2026-08-01', end_date: '2026-08-01', persist: true });
  const calculated = await service.getTrainingDNA({ start_date: '2026-08-01', end_date: '2026-08-02', persist: true });
  assert.equal(calculated.training_dna.persisted, false);
  assert.equal(calculated.training_dna.version, null);
  assert.equal(calculated.training_dna.saved_version, 1);
  assert.ok(calculated.training_dna.warnings.includes('training_dna_persistence_failed'));
  assert.equal(artifact.version, 1);
});

async function submitPreviewed(service, args) {
  if (!args.confirm) return service.upsertTrainingRecords(args);
  const preview = await service.previewTrainingUpsert({ records: args.records });
  return service.upsertTrainingRecords({ ...args, preview_id: preview.preview_id });
}
