'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { analyzeTrainingRange } = require('../src/trends.js');
const { parseTrainingRecords } = require('../src/parser.js');

test('trend analysis aggregates sessions, volume, weekly frequency, and exercises', () => {
  const result = analyzeTrainingRange({
    dates: ['2026-07-27', '2026-07-28', '2026-07-29'],
    missing_dates: ['2026-07-29'],
    data_freshness: 'mixed',
    records: [
      { record_date: '2026-07-27', title: '胸部训练', sets: 3, total_reps: 26, volume: 1560 },
      { record_date: '2026-07-27', title: '三头训练', sets: 2, total_reps: 20, volume: 400 },
      { record_date: '2026-07-28', title: '背部训练', sets: 4, total_reps: 32, volume: 1800, parse_status: 'partial' }
    ]
  });
  assert.equal(result.training_days, 2);
  assert.deepEqual(result.training_dates, ['2026-07-27', '2026-07-28']);
  assert.equal(result.record_count, 3);
  assert.equal(result.total_sets, 9);
  assert.equal(result.total_reps, 78);
  assert.equal(result.estimated_volume, 3760);
  assert.deepEqual(result.missing_dates, ['2026-07-29']);
  assert.equal(result.data_freshness, 'mixed');
  assert.equal(result.weekly[0].week_start, '2026-07-27');
  assert.equal(result.weekly[0].training_days, 2);
  assert.deepEqual(result.daily, [
    { date: '2026-07-27', volume: 1960, sets: 5, record_count: 2 },
    { date: '2026-07-28', volume: 1800, sets: 4, record_count: 1 }
  ]);
  assert.equal(result.exercise_frequency[0].name, '背部训练');
  assert.equal(result.parse_warnings, 1);
  assert.equal(result.exercise_performance_exercise, '背部训练');
  assert.deepEqual(result.exercise_performance, [{ label: '2026-07-28', value: 1800, exercise: '背部训练', value_type: 'volume_kg' }]);
});

test('trend analysis exposes dated main-exercise performance without inventing values', () => {
  const result = analyzeTrainingRange({
    dates: ['2026-08-01', '2026-08-02'],
    records: [
      { record_date: '2026-08-01', title: '卧推', sets: 3, reps: 8, weight: '60kg', volume: 1440 },
      { record_date: '2026-08-02', title: '卧推', sets: 3, reps: 8, weight: '62.5kg', volume: 1500 },
      { record_date: '2026-08-02', title: '拉力器', sets: 2, reps: 12 }
    ]
  });
  assert.equal(result.exercise_performance_exercise, '卧推');
  assert.deepEqual(result.exercise_performance.map(({ label, value, value_type }) => ({ label, value, value_type })), [
    { label: '2026-08-01', value: 60, value_type: 'weight_kg' },
    { label: '2026-08-02', value: 62.5, value_type: 'weight_kg' }
  ]);
});

test('trend ranking uses Chinese collation for same-day ties', () => {
  const records = [
    { record_date: '2026-08-01', title: '三头训练', volume: 400 },
    { record_date: '2026-08-01', title: '背部训练', volume: 1800 }
  ];
  for (const input of [records, [...records].reverse()]) {
    const result = analyzeTrainingRange({ records: input });
    assert.equal(result.exercise_performance_exercise, '背部训练');
    assert.deepEqual(result.exercise_frequency.map(({ name }) => name), ['背部训练', '三头训练']);
  }
});

test('official workout order and timestamps do not change movement or aerobic metrics', () => {
  const dates = ['2026-08-01', '2026-08-02'];
  const records = parseTrainingRecords([
    `${dates[0]},id:a,胸部训练,train_time:1785580200000-1785583800000,1.卧推,1组,60kg,10次,2.飞鸟,1组,20kg,10次`,
    `${dates[1]},id:b,胸部训练,train_time:1785666600000-1785670200000,1.飞鸟,1组,20kg,10次,2.卧推,1组,60kg,10次`
  ]);
  delete records[1].exercise_groups; // Cache created before this parser version.
  const result = analyzeTrainingRange({ dates, records, planned_sessions_per_week: 2 });
  const expectedLoad = { 卧推: 60, 飞鸟: 20 }[result.exercise_performance_exercise];
  assert.ok(expectedLoad);
  assert.deepEqual(result.exercise_performance.map(point => point.value), [expectedLoad, expectedLoad]);
  assert.equal(result.estimated_volume, 1600);
  assert.equal(result.summary.totals.aerobic_minutes, 0);
  assert.equal(result.summary.adherence.known, false);
});

test('a performance curve keeps workload and load as separate metrics', () => {
  const result = analyzeTrainingRange({ records: [
    { record_date: '2026-08-01', title: 'Press', weight: '60kg', sets: 2 },
    { record_date: '2026-08-01', title: 'Press', volume: 1200, sets: 2 }
  ] });
  assert.equal(result.exercise_performance.length, 1);
  assert.equal(result.exercise_performance[0].value_type, result.exercise_performance_value_type);
});

test('trend analysis normalizes lb and kg before comparing main-exercise performance', () => {
  const result = analyzeTrainingRange({
    dates: ['2026-08-01', '2026-08-02'],
    records: [
      { record_date: '2026-08-01', title: '鍗ф帹', sets: 3, reps: 8, weight: '100lb' },
      { record_date: '2026-08-02', title: '鍗ф帹', sets: 3, reps: 8, weight: '50kg' }
    ]
  });
  assert.deepEqual(result.exercise_performance.map((item) => item.value), [45.359, 50]);
  assert.equal(result.exercise_performance_value_type, 'weight_kg');
});

test('trend analysis sorts unsorted date inputs before filtering records', () => {
  const result = analyzeTrainingRange({
    dates: ['2026-08-03', '2026-08-01'],
    records: [
      { record_date: '2026-08-01', title: '鍗ф帹', sets: 3, reps: 8, volume: 100 },
      { record_date: '2026-08-03', title: '鍗ф帹', sets: 3, reps: 8, volume: 120 }
    ]
  });
  assert.equal(result.training_days, 2);
  assert.equal(result.date_start, '2026-08-01');
  assert.equal(result.date_end, '2026-08-03');
});

test('trend analysis reports an empty range without inventing metrics', () => {
  const result = analyzeTrainingRange({ dates: ['2026-08-01'], records: [], missing_dates: [], data_freshness: 'cached' });
  assert.equal(result.training_days, 0);
  assert.equal(result.record_count, 0);
  assert.equal(result.estimated_volume, 0);
  assert.deepEqual(result.weekly, []);
  assert.deepEqual(result.daily, []);
  assert.deepEqual(result.exercise_frequency, []);
});

test('trend analysis exposes conservative training DNA with separate aerobic and resistance evidence', () => {
  const result = analyzeTrainingRange({
    dates: ['2026-01-05', '2026-01-07', '2026-01-12', '2026-01-14'],
    records: [
      { record_date: '2026-01-05', title: '卧推', sets: 3, reps: 8, weight: '60kg', volume: 1440 },
      { record_date: '2026-01-07', title: '跑步', raw_text: '2026-01-07,跑步,time:1800s,4.5km,140bpm' },
      { record_date: '2026-01-12', title: '卧推', sets: 3, reps: 8, weight: '62.5kg', volume: 1500 },
      { record_date: '2026-01-14', title: '跑步', raw_text: '2026-01-14,跑步,time:1920s,4.9km,141bpm' }
    ]
  });

  assert.equal(result.training_dna.schema_version, '1.0');
  assert.equal(result.training_dna.metrics.resistance.sessions, 2);
  assert.equal(result.training_dna.metrics.aerobic.sessions, 2);
  assert.equal(result.training_dna.dimensions.resistance_response.status, 'emerging');
  assert.equal(result.training_dna.dimensions.aerobic_response.status, 'emerging');
  assert.ok(result.training_dna.evidence_ledger.length >= 4);
});

test('trend analysis excludes records outside the requested date list and unknown rows', () => {
  const result = analyzeTrainingRange({
    dates: ['2026-08-01', '2026-08-02'],
    records: [
      { record_date: '2026-07-31', title: '卧推', sets: 3, reps: 8, volume: 1440 },
      { record_date: '2026-08-01', title: '状态记录' },
      { record_date: '2026-08-02', title: '卧推', sets: 3, reps: 8, volume: 1500 }
    ]
  });

  assert.equal(result.training_days, 1);
  assert.equal(result.record_count, 1);
  assert.equal(result.estimated_volume, 1500);
  assert.deepEqual(result.training_dates, ['2026-08-02']);
});
