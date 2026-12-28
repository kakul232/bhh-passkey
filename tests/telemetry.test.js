import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildQuotaDateRange,
  buildSingleQuotaDayRange,
  buildSortedDays,
  getQuotaDayStartUtc,
  isFreeTierStorageRegion,
  isValidQuotaDateKey,
  summarizeHostingVersions,
  sumTimeSeriesByDay,
  toQuotaDateKey
} from '../api/telemetry/_lib/firebaseTelemetryHandler.js';

test('PT quota date helpers align to midnight America/Los_Angeles (PST & PDT)', () => {
  // 2026-12-27T19:06:00Z is 2026-12-28 00:36 IST, but still 2026-12-27 11:06 PST
  const winterNow = new Date('2026-12-27T19:06:00.000Z');
  assert.equal(toQuotaDateKey(winterNow.toISOString()), '2026-12-27');

  // PST midnight (UTC-8) -> 08:00:00Z
  assert.equal(getQuotaDayStartUtc('2026-12-27').toISOString(), '2026-12-27T08:00:00.000Z');
  // PDT midnight (UTC-7) -> 07:00:00Z
  assert.equal(getQuotaDayStartUtc('2026-07-15').toISOString(), '2026-07-15T07:00:00.000Z');

  const range = buildQuotaDateRange(7, winterNow);
  assert.equal(range.todayKey, '2026-12-27');
  assert.equal(range.startKey, '2026-12-21');
  assert.equal(range.startTime, '2026-12-21T08:00:00.000Z');
  assert.equal(range.endTime, winterNow.toISOString());

  const days = buildSortedDays(7, winterNow, new Map([['2026-12-27', 103000]]));
  assert.equal(days.length, 7);
  assert.equal(days[0], '2026-12-21');
  assert.equal(days[days.length - 1], '2026-12-27');
});

test('sumTimeSeriesByDay keeps 23:00-00:00 PT bucket on the same quota day', () => {
  const { byDay, total } = sumTimeSeriesByDay([
    {
      points: [
        {
          // 2026-12-27 23:00 PST -> 2026-12-28 00:00 PST
          interval: {
            startTime: '2026-12-28T07:00:00.000Z',
            endTime: '2026-12-28T08:00:00.000Z'
          },
          value: { int64Value: '50000' }
        },
        {
          // 2026-12-28 00:00 PST -> 2026-12-28 01:00 PST
          interval: {
            startTime: '2026-12-28T08:00:00.000Z',
            endTime: '2026-12-28T09:00:00.000Z'
          },
          value: { int64Value: '3000' }
        }
      ]
    }
  ]);

  assert.equal(total, 53000);
  assert.equal(byDay.get('2026-12-27'), 50000);
  assert.equal(byDay.get('2026-12-28'), 3000);
});

test('summarizeHostingVersions excludes EXPIRED, DELETED, ABANDONED, and CREATED from retainedVersions', () => {
  const summary = summarizeHostingVersions([
    { status: 'FINALIZED', versionBytes: 12000000, createTime: '2026-12-27T18:23:00Z' },
    { status: 'FINALIZED', versionBytes: 12000000, createTime: '2026-12-27T18:08:00Z' },
    { status: 'CREATED', versionBytes: 500000, createTime: '2026-12-27T18:30:00Z' },
    { status: 'EXPIRED', versionBytes: 15000000, createTime: '2026-12-10T10:00:00Z' },
    { status: 'DELETED', versionBytes: 14000000, createTime: '2026-12-05T10:00:00Z' },
    { status: 'ABANDONED', versionBytes: 1000000, createTime: '2026-12-01T10:00:00Z' }
  ]);

  assert.equal(summary.finalizedCount, 2);
  assert.equal(summary.retainedVersions, 2);
  assert.equal(summary.totalBytes, 24500000);
  assert.equal(summary.statusCounts.EXPIRED, 1);
  assert.equal(summary.latestDeployAt, '2026-12-27T18:30:00Z');
});

test('buildSingleQuotaDayRange returns exact PT day window and rejects invalid/future dates', () => {
  const now = new Date('2026-12-28T10:00:00.000Z'); // 2026-12-28 02:00 PST
  assert.equal(isValidQuotaDateKey('2026-12-27'), true);
  assert.equal(isValidQuotaDateKey('2026-02-30'), false);
  assert.equal(isValidQuotaDateKey('27-12-2026'), false);

  const pastDay = buildSingleQuotaDayRange('2026-12-27', now);
  assert.equal(pastDay.startTime, '2026-12-27T08:00:00.000Z');
  assert.equal(pastDay.endTime, '2026-12-28T08:00:00.000Z');
  assert.equal(pastDay.todayKey, '2026-12-27');

  const currentDay = buildSingleQuotaDayRange('2026-12-28', now);
  assert.equal(currentDay.startTime, '2026-12-28T08:00:00.000Z');
  assert.equal(currentDay.endTime, now.toISOString());

  assert.throws(() => buildSingleQuotaDayRange('2026-12-29', now), /future date/i);
  assert.throws(() => buildSingleQuotaDayRange('bad-date', now), /invalid date/i);
});

test('isFreeTierStorageRegion identifies eligible US Cloud Storage regions only', () => {
  assert.equal(isFreeTierStorageRegion('US-CENTRAL1'), true);
  assert.equal(isFreeTierStorageRegion('us-east1'), true);
  assert.equal(isFreeTierStorageRegion('us-west1'), true);
  assert.equal(isFreeTierStorageRegion('ASIA-SOUTH1'), false);
  assert.equal(isFreeTierStorageRegion('europe-west1'), false);
  assert.equal(isFreeTierStorageRegion(''), false);
});
