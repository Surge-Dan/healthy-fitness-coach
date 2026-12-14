'use strict';

const { deriveReviewFacts, buildDecisionLogEntry } = require('../../../skills/healthy-fitness-coach/references/review-decision-engine.js');
const { extractTrainingDNA, validDate } = require('./training-dna.js');
const { buildTrainingGuidance } = require('./training-guidance.js');
const { summarizeTrainingRange } = require('./training-summary.js');
const { trainingExerciseGroups } = require('./parser.js');
const compareExerciseNames = new Intl.Collator('zh-CN').compare;

function parseDate(value) {
  const normalized = validDate(value);
  if (!normalized) return null;
  const date = new Date(`${normalized}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function weekStart(dateString) {
  const date = parseDate(dateString);
  if (!date) return undefined;
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - day + 1);
  return date.toISOString().slice(0, 10);
}

function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function numericWeight(value) {
  const match = String(value ?? '').match(/-?\d+(?:\.\d+)?/);
  if (!match) return 0;
  const amount = Number(match[0]);
  return /lb|lbs|磅/i.test(String(value)) ? Number((amount * 0.45359237).toFixed(3)) : amount;
}

function isRestDay(record) {
  return record?.kind === 'rest_day' || /^(休息日|rest(?: day)?|off)$/i.test(String(record?.title || record?.name || '').trim());
}

function isTrackable(record) {
  if (!record || isRestDay(record)) return false;
  if (record.kind === 'resistance' || record.kind === 'aerobic') return true;
  if ([record.sets, record.reps, record.total_reps, record.weight, record.volume, record.duration_min, record.distance_km, record.avg_hr].some((value) => value !== undefined && value !== null && value !== '')) return true;
  const text = `${record.title || ''} ${record.name || ''} ${record.raw_text || ''}`;
  return /(跑步|慢跑|快走|走路|骑行|单车|自行车|游泳|划船|椭圆机|登山|爬楼|有氧|hiit|间歇跑|cycling|running|walking|swim|rowing|elliptical|cardio|力量|无氧|阻力|杠铃|哑铃|深蹲|卧推|硬拉|推举|拉力器)/i.test(text);
}

function numericVolume(record) {
  const value = numeric(record?.volume);
  return /lb|磅/i.test(String(record?.volume_unit || '')) ? value * 0.45359237 : value;
}

function analyzeTrainingRange(input = {}, { summaryOnly = false } = {}) {
  const dates = (Array.isArray(input.dates) ? input.dates : []).filter((value) => validDate(value)).sort();
  const rangeStart = dates[0];
  const rangeEnd = dates[dates.length - 1];
  const records = (Array.isArray(input.records) ? input.records : []).filter((record) => {
    const date = validDate(record?.record_date);
    return Boolean(date && isTrackable(record) && (!rangeStart || date >= rangeStart) && (!rangeEnd || date <= rangeEnd));
  });
  const trainingDates = new Set(records.map((record) => record.record_date).filter(Boolean));
  const weeklyMap = new Map();
  const dailyMap = new Map();
  const exercises = new Map();
  const performance = new Map();
  let totalSets = 0;
  let totalReps = 0;
  let estimatedVolume = 0;
  let parseWarnings = 0;
  const addPerformance = (name, label, value, value_type) => {
    const key = JSON.stringify([name, value_type]);
    const series = performance.get(key) || { name, last_date: label, values: [] };
    if (label > series.last_date) series.last_date = label;
    series.values.push({ label, value, exercise: name, value_type });
    performance.set(key, series);
  };

  for (const record of records) {
    const recordDate = record.record_date;
    const week = weekStart(recordDate);
    if (week) {
      if (!weeklyMap.has(week)) weeklyMap.set(week, { week_start: week, dates: new Set(), record_count: 0, volume: 0 });
      const bucket = weeklyMap.get(week);
      bucket.dates.add(recordDate);
      bucket.record_count += 1;
      bucket.volume += numericVolume(record);
    }
    if (recordDate) {
      if (!dailyMap.has(recordDate)) dailyMap.set(recordDate, { date: recordDate, volume: 0, sets: 0, record_count: 0 });
      const day = dailyMap.get(recordDate);
      day.volume += numericVolume(record);
      day.sets += numeric(record.sets);
      day.record_count += 1;
    }
    totalSets += numeric(record.sets);
    totalReps += numeric(record.total_reps || (record.sets && record.reps ? record.sets * record.reps : 0));
    estimatedVolume += numericVolume(record);
    if (record.parse_status && record.parse_status !== 'complete') parseWarnings += 1;
    if (Array.isArray(record.warnings) && record.warnings.length) parseWarnings += 1;
    const name = record.title || record.name;
    if (name) {
      const current = exercises.get(name) || { name, count: 0, last_date: '' };
      current.count += 1;
      if (recordDate && recordDate > current.last_date) current.last_date = recordDate;
      exercises.set(name, current);
      const groups = trainingExerciseGroups(record);
      if (groups.length) {
        const topLoads = new Map();
        for (const group of groups) {
          if (!group.exercise) continue;
          const kg = numericWeight(`${group.weight}${group.unit}`);
          if (kg > 0) topLoads.set(group.exercise, Math.max(kg, topLoads.get(group.exercise) || 0));
        }
        for (const [exercise, kg] of topLoads) addPerformance(exercise, recordDate, kg, 'weight_kg');
        if (!topLoads.size && numericVolume(record) > 0) addPerformance(name, recordDate, numericVolume(record), 'volume_kg');
      } else {
        const weight = numericWeight(record.weight);
        const volume = numericVolume(record);
        if (weight > 0) addPerformance(name, recordDate, weight, 'weight_kg');
        else if (volume > 0) addPerformance(name, recordDate, volume, 'volume_kg');
      }
    }
  }

  const weekly = [...weeklyMap.values()]
    .sort((a, b) => a.week_start.localeCompare(b.week_start))
    .map((bucket) => ({
      week_start: bucket.week_start,
      training_days: bucket.dates.size,
      record_count: bucket.record_count,
      estimated_volume: bucket.volume
    }));
  const exercise_frequency = [...exercises.values()].sort((a, b) => b.count - a.count || b.last_date.localeCompare(a.last_date) || compareExerciseNames(a.name, b.name));
  const daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const mainPerformance = [...performance.values()]
    .sort((a, b) => b.values.length - a.values.length || b.last_date.localeCompare(a.last_date)
      || compareExerciseNames(a.name, b.name) || a.values[0].value_type.localeCompare(b.values[0].value_type, 'en'))[0];
  const exercise_performance = mainPerformance
    ? mainPerformance.values.sort((a, b) => a.label.localeCompare(b.label))
    : [];

  const result = {
    date_start: dates[0],
    date_end: dates[dates.length - 1],
    training_days: trainingDates.size,
    training_dates: [...trainingDates].sort(),
    record_count: records.length,
    total_sets: totalSets,
    total_reps: totalReps,
    estimated_volume: estimatedVolume,
    weekly,
    daily,
    exercise_frequency,
    exercise_performance_exercise: mainPerformance?.name,
    exercise_performance,
    exercise_performance_value_type: mainPerformance ? (exercise_performance[0]?.value_type || 'unknown') : undefined,
    missing_dates: Array.isArray(input.missing_dates) ? input.missing_dates.slice() : [],
    parse_warnings: parseWarnings,
    data_freshness: input.data_freshness || 'unknown',
    training_dna: extractTrainingDNA({
      records,
      dateStart: dates[0],
      dateEnd: dates[dates.length - 1],
      plannedSessionsPerWeek: input.planned_sessions_per_week,
      profile: input.profile,
      missingDates: Array.isArray(input.missing_dates) ? input.missing_dates : []
    })
  };
  result.summary = summarizeTrainingRange(result);
  result.guidance = buildTrainingGuidance({ goal: input.profile?.goal, profile: input.profile, frequency_per_week: input.planned_sessions_per_week, trends: result });
  return summaryOnly ? { summary: result.summary, guidance: result.guidance } : result;
}

function buildTrainingReviewWindow({ range = {}, profile = null } = {}) {
  const records = Array.isArray(range.records) ? range.records : [];
  const dateStart = validDate(range.date_start) || range.dates?.[0] || validDate(records[0]?.record_date);
  const dateEnd = validDate(range.date_end) || range.dates?.[range.dates.length - 1] || validDate(records[records.length - 1]?.record_date) || dateStart;
  const reviewFacts = deriveReviewFacts({
    records: records.filter(record => !isRestDay(record)).map(record => {
      const groups = trainingExerciseGroups(record);
      const exercises = new Set(groups.map(group => group.exercise));
      const [exercise] = exercises;
      if (exercises.size !== 1 || !exercise) return record;
      const load_kg = groups.reduce((max, group) => Math.max(max, numericWeight(`${group.weight}${group.unit}`)), 0);
      return load_kg > 0 && !record.mixed_units ? { ...record, exercise, load_kg } : record;
    }),
    date_start: dateStart,
    date_end: dateEnd,
    missing_dates: Array.isArray(range.missing_dates) ? range.missing_dates : [],
    mixed_units: records.some(record => record.mixed_units),
    review_date: dateEnd,
    profile
  });
  const reviewDecision = buildDecisionLogEntry({
    facts: reviewFacts,
    date: dateEnd || 'unknown',
    review_date: dateEnd || 'unknown',
    current_program: profile?.current_program || profile?.currentProgram || {}
  });
  return { window_id: `${dateStart || 'unknown'}/${dateEnd || 'unknown'}`, facts: reviewFacts,
    decision: { ...reviewDecision.decision, validation: reviewDecision.validation } };
}

function buildReviewFirstTrainingDNA({ range, profile, previous_dna, windows } = {}) {
  return extractTrainingDNA({ windows: windows ?? [buildTrainingReviewWindow({ range, profile })], previousDNA: previous_dna });
}

module.exports = { analyzeTrainingRange, buildReviewFirstTrainingDNA, buildTrainingReviewWindow, weekStart };
