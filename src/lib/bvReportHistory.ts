import { getTodayIST } from './streakUtils';
import { bvMembershipJoinedOn } from './bvReportAttendance';
import { findAllByIn } from './scopedEntryReads';
import { BvAttendance, BvSessions } from '@/lib/backend-sdk';
import { collectOwnerKeys, readPages } from './scopedEntryReads';
import type { ReportAttendanceRecord } from './bvReportAttendance';

export const BV_REPORT_IDENTITY_FIELDS = ['id', 'userId', 'email', 'uid', 'authUid', 'firebaseUid',
  'firebaseUserId', 'firebaseAuthUid', 'authId', 'authUserId', 'firebaseId', 'firebaseAuthId', 'firebase_id'];

/** Single-group reports use the saved session group, including legacy relation arrays. */
export async function readGroupReportAttendance(groupRefs: string[], startDate?: string, endDate?: string) {
  const values = groupRefs.flatMap(ref => [ref, [ref]]);
  const pages = await Promise.all(['group', 'groupId'].map(field =>
    readPages(query => BvAttendance.findAll(query), { [field]: { in: values } },
      ['id', 'user', 'group', 'groupId', 'attendanceDate', 'session', 'present', 'status'])));
  const records = new Map<string, ReportAttendanceRecord & { id: string }>();
  for (const row of pages.flat()) {
    const group = (Array.isArray(row.group) ? row.group[0] : row.group)
      || (Array.isArray(row.groupId) ? row.groupId[0] : row.groupId);
    const date = String(row.attendanceDate || '').slice(0, 10);
    if (groupRefs.includes(group) && date && (!startDate || date >= startDate) && (!endDate || date <= endDate)) {
      records.set(row.id, row);
    }
  }
  return [...records.values()];
}

/** Read history only for members already authorized by the report's group scope.
 * Former groups may belong to another facilitator; their other members must
 * never be included. Equality queries also support legacy relation arrays. */
export async function readBvReportHistory(users: Record<string, unknown>[], startDate?: string, endDate?: string) {
  const values = collectOwnerKeys(users, BV_REPORT_IDENTITY_FIELDS).flatMap(key => [key, [key]]);
  const records = new Map<string, ReportAttendanceRecord & { id: string }>();
  const chunks: typeof values[] = [];
  for (let index = 0; index < values.length; index += 30) chunks.push(values.slice(index, index + 30));
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      let offset = 0;
      while (true) {
        const page = await BvAttendance.findAll({
          filters: { user: { in: chunk } },
          fields: ['id', 'user', 'group', 'groupId', 'attendanceDate', 'session', 'present', 'status'],
          limit: 2000, offset,
        });
        for (const record of page.records) {
          const date = String(record.attendanceDate || '').slice(0, 10);
          // Sadhana-generated, group-less rows are not official attendance.
          if (!(record.group || record.groupId) || !date || (startDate && date < startDate) || (endDate && date > endDate)) continue;
          records.set(String(record.id), record);
        }
        if (!page.hasMore || page.records.length === 0) break;
        offset += page.records.length;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, chunks.length) }, worker));
  return [...records.values()];
}

/** Advance leave saves used to create an entire roster of absences. Preserve
 * subsequent real attendance even when the original session timestamp remains. */
export async function conductedPwAttendance(records: ReportAttendanceRecord[], today = getTodayIST()) {
  const sessionId = (row: ReportAttendanceRecord) => String(Array.isArray(row.session) ? row.session[0] : row.session || '');
  const eligible = records.filter(row => String(row.attendanceDate || '').slice(0, 10) <= today);
  const confirmed = new Set(eligible.filter(row => row.present || row.status === 'P').map(sessionId));
  const candidates = eligible.map(sessionId).filter(id => id && !confirmed.has(id));
  if (!candidates.length) return eligible;
  const sessions = await findAllByIn(query => BvSessions.findAll(query), 'id', candidates, {},
    ['id', 'conductedAt', 'sessionDate']);
  const advance = new Set(sessions.filter(session => {
    const createdOn = bvMembershipJoinedOn(session.conductedAt);
    return createdOn && createdOn < session.sessionDate;
  }).map(session => session.id));
  return eligible.filter(row => !advance.has(sessionId(row)));
}
