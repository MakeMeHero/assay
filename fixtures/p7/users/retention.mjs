#!/usr/bin/env node
/**
 * Measures the P7 retention definition from a declared cohort and an NDJSON
 * activity log:
 *
 *   - each cohort user must have activity in each of the first four weeks
 *     starting from their first active day (continuous 4-week use)
 *   - retained users must also be active in week 5 (days 29-35)
 *   - retention ratio = retained / target_size; threshold is 0.6
 *
 * The included cohort is SYNTHETIC. Running this file is a measurement-kit
 * check, not evidence that five real users were retained.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}

const cohortFile = path.resolve(flag('cohort', path.join(here, 'cohort.json')));
const usageFile = path.resolve(flag('usage', path.join(here, 'sample-usage.ndjson')));
const outFile = path.resolve(flag('out', path.join(here, 'retention-report.json')));

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
function dayNumber(date) {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / DAY);
}

const cohort = JSON.parse(await readFile(cohortFile, 'utf8'));
const usageText = await readFile(usageFile, 'utf8');
const usage = [];
for (const [index, line] of usageText.split(/\r?\n/).entries()) {
  if (line.trim().length === 0) continue;
  try {
    usage.push(JSON.parse(line));
  } catch {
    throw new Error(`usage line ${index + 1} is not valid JSON`);
  }
}

const datesByUser = new Map();
for (const event of usage) {
  if (typeof event.user_id !== 'string' || typeof event.date !== 'string') {
    throw new Error('usage entries require user_id and date');
  }
  if (!datesByUser.has(event.user_id)) datesByUser.set(event.user_id, new Set());
  datesByUser.get(event.user_id).add(event.date);
}

const users = [];
for (const user of cohort.users ?? []) {
  const dates = [...(datesByUser.get(user.user_id) ?? [])].sort();
  if (dates.length === 0) {
    users.push({
      user_id: user.user_id,
      first_active: null,
      active_weeks: [],
      four_week_continuous: false,
      week5_active: false,
      retained: false,
    });
    continue;
  }
  const first = dayNumber(dates[0]);
  const weeks = new Set(dates.map((date) => Math.floor((dayNumber(date) - first) / 7)));
  const activeWeeks = [...weeks].filter((week) => week >= 0 && week <= 4).sort();
  const fourWeekContinuous = [0, 1, 2, 3].every((week) => weeks.has(week));
  const week5Active = weeks.has(4);
  users.push({
    user_id: user.user_id,
    first_active: dates[0],
    active_weeks: activeWeeks,
    four_week_continuous: fourWeekContinuous,
    week5_active: week5Active,
    retained: fourWeekContinuous && week5Active,
  });
}

const targetSize = Number(cohort.target_size);
const enrolled = users.length;
const retained = users.filter((item) => item.retained).length;
const ratio = targetSize > 0 ? retained / targetSize : 0;
const report = {
  cohort_id: cohort.cohort_id,
  origin: cohort.origin ?? 'unspecified',
  real_cohort: cohort.origin === 'real',
  generated_at: new Date().toISOString(),
  definition: {
    continuous_weeks: 4,
    week5_active_required: true,
    threshold: 0.6,
  },
  target_size: targetSize,
  enrolled,
  four_week_continuous: users.filter((item) => item.four_week_continuous).length,
  week5_active: users.filter((item) => item.week5_active).length,
  retained,
  retention_ratio: ratio,
  threshold_met: enrolled >= targetSize && ratio >= 0.6,
  users,
  dod_evidence: {
    satisfies_real_user_retention: cohort.origin === 'real' && enrolled >= targetSize && ratio >= 0.6,
    note:
      cohort.origin === 'real'
        ? 'Real cohort data; confirm consent and pseudonymization before archiving.'
        : 'Synthetic demonstration data only. This does not satisfy the P7 real-user retention requirement.',
  },
};

await writeFile(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(
  `${JSON.stringify({
    cohort_id: report.cohort_id,
    origin: report.origin,
    enrolled,
    retained,
    retention_ratio: ratio,
    threshold_met: report.threshold_met,
    satisfies_real_user_retention: report.dod_evidence.satisfies_real_user_retention,
  })}\n`,
);