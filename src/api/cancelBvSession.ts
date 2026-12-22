import { z } from 'zod';
import { getFirestore } from 'firebase-admin/firestore';
import { AppError } from '@/lib/backend-sdk';
import { createEndpoint } from '@/lib/backend-sdk';
import { callerCanRecordGroupAttendance, findAttendanceGroup } from '@/lib/bvAttendanceAccess';

export default createEndpoint({
  description: 'Undo a BV session recorded on a day when no meeting was held',
  authenticated: true,
  inputSchema: z.object({
    groupId: z.string().min(1),
    sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  outputSchema: z.object({ success: z.boolean(), removedMarks: z.number() }),
  execute: async ({ input, context }) => {
    const group = await findAttendanceGroup(input.groupId, [
      'id', 'groupId', 'groupName', 'segment', 'bvslLeader', 'bvslId', 'bvslName',
      'rgsfId', 'subFacilitatorId', 'subFacilitator', 'supervisorId', 'supervisorUserId', 'supervisorName',
    ]);
    if (!group) throw new AppError({ code: 'NOT_FOUND', message: 'Group not found' });
    if (!(await callerCanRecordGroupAttendance(group, context.user))) {
      throw new AppError({ code: 'FORBIDDEN', message: 'Only this Reading Group’s RGF or RGSF can undo attendance' });
    }

    const db = getFirestore();
    const archiveRef = db.collection('BvSessionCorrections').doc(`${group.id}_${input.sessionDate}`);
    return db.runTransaction(async transaction => {
      const sessions = await transaction.get(db.collection('BvSessions')
        .where('group', '==', group.id).where('sessionDate', '==', input.sessionDate));
      const marks = await transaction.get(db.collection('BvAttendance')
        .where('group', '==', group.id).where('attendanceDate', '==', input.sessionDate));
      const archive = await transaction.get(archiveRef);
      if (sessions.size > 1 || marks.size > 500) {
        throw new AppError({ code: 'BAD_REQUEST', message: 'Unexpected attendance records. Please contact an administrator.' });
      }
      if (archive.exists) throw new AppError({ code: 'BAD_REQUEST', message: 'This session was already undone.' });
      if (sessions.empty && marks.empty) return { success: true, removedMarks: 0 };

      transaction.create(archiveRef, {
        group: group.id,
        sessionDate: input.sessionDate,
        cancelledAt: new Date().toISOString(),
        cancelledBy: context.user?.id || '',
        sessions: sessions.docs.map(doc => ({ id: doc.id, data: doc.data() })),
        attendance: marks.docs.map(doc => ({ id: doc.id, data: doc.data() })),
      });
      marks.docs.forEach(doc => transaction.delete(doc.ref));
      sessions.docs.forEach(doc => transaction.delete(doc.ref));
      return { success: true, removedMarks: marks.size };
    });
  },
});
