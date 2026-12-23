import assert from 'node:assert/strict';
import test from 'node:test';
import { BvSessions } from '../src/lib/app-backend-sdk';
import { conductedPwAttendance } from '../src/lib/bvReportHistory';

test('PW reports skip future days and advance leave rosters until attendance is recorded', async t => {
  const date = '2026-12-23';
  const leave = { session: 'advance', attendanceDate: date, status: 'L', present: false };
  const absent = { ...leave, status: 'A' };
  const confirmed = { ...absent, session: 'actual' };
  const legacy = { ...absent, session: undefined };
  const future = { ...confirmed, attendanceDate: '2026-12-24' };
  t.mock.method(BvSessions, 'findAll', async () => ({ records: [
    { id: 'advance', sessionDate: date, conductedAt: '2026-12-17T10:00:00Z' },
    { id: 'actual', sessionDate: date, conductedAt: '2026-12-22T19:00:00Z' },
  ], hasMore: false }));
  assert.deepEqual(await conductedPwAttendance([leave, absent, confirmed, legacy, future], date), [confirmed, legacy]);
  const updated = [leave, absent, { ...absent, status: 'P', present: true }];
  assert.deepEqual(await conductedPwAttendance(updated, date), updated);
});
