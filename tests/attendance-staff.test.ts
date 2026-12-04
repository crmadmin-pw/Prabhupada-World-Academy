import assert from 'node:assert/strict';
import test from 'node:test';
import * as sdk from '../src/lib/app-backend-sdk';
import conductBvSession from '../src/api/conductBvSession';
import getAttendanceForDate from '../src/api/getAttendanceForDate';
import getBvslMembers from '../src/api/getBvslMembers';
import recordBvAttendanceMinutes from '../src/api/recordBvAttendanceMinutes';

const rgf = {
  id: 'staff-rgf-doc',
  userId: 'STAFF-RGF',
  fullName: 'Richa Dewan',
  email: 'richa@example.invalid',
  firebaseUid: 'firebase-richa',
  status: 'Active',
  isBvFacilitator: true,
};
const rgsf = {
  id: 'staff-rgsf-doc',
  userId: 'STAFF-RGSF',
  fullName: 'Nitya RGSF',
  email: 'nitya@example.invalid',
  status: 'Active',
  isBvSubFacilitator: true,
};
const devotee = {
  id: 'staff-devotee-doc',
  userId: 'STAFF-DEVOTEE',
  fullName: 'Geetha Nagaraju',
  status: 'Active',
};
const group = {
  id: 'staff-group-doc',
  groupId: 'STAFF-GROUP',
  groupName: 'Nityananda new',
  bvslLeader: rgf.id,
  bvslId: rgf.userId,
  bvslName: rgf.fullName,
  subFacilitatorId: rgsf.id,
  rgsfId: rgsf.userId,
  subFacilitator: rgsf.fullName,
};

function mockDatabase(t: any, attendance: any[] = [], extras?: {
  users?: any[];
  group?: Record<string, unknown>;
  otherGroups?: Record<string, unknown>[];
  memberships?: Record<string, unknown>[];
}) {
  const fixture: Record<string, any[]> = {
    Users: [rgf, rgsf, devotee, ...(extras?.users || [])],
    BvGroups: [{ ...group, ...(extras?.group || {}) }, ...(extras?.otherGroups || [])],
    BvGroupMembers: [
      { id: 'staff-member', group: group.id, groupId: group.groupId, user: devotee.id, userId: devotee.userId },
      ...(extras?.memberships || []),
    ],
    BvAttendance: attendance,
    BvSessions: [],
  };
  const matches = (record: any, filters: any) => Object.entries(filters || {}).every(([field, value]: any) => {
    const actual = record[field];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (value.in) return [actual].flat().some(item => value.in.includes(item));
      return true;
    }
    return [actual].flat().includes(value);
  });
  const created: any[] = [];
  for (const [name, table] of Object.entries(sdk) as [string, any][]) {
    if (typeof table?.findAll !== 'function') continue;
    const query = (options: any = {}) => {
      let records = (fixture[name] || []).filter(record => matches(record, options.filters));
      if (options.id) records = records.filter(record => record.id === options.id);
      if (options.fields) {
        records = records.map(record =>
          Object.fromEntries(options.fields.map((field: string) => [field, record[field]])),
        );
      }
      return { records, hasMore: false };
    };
    t.mock.method(table, 'findAll', async (options: any) => query(options));
    t.mock.method(table, 'findOne', async (options: any) => query(options).records[0]);
    if (name === 'BvSessions') {
      t.mock.method(table, 'create', async () => ({ id: 'staff-session' }));
    }
    if (name === 'BvAttendance') {
      t.mock.method(table, 'bulkCreate', async ({ records }: any) => {
        created.push(...records);
        return { records };
      });
      t.mock.method(table, 'update', async () => ({}));
    }
  }
  return created;
}

test('attendance lists the group RGF and RGSF with the members', async (t) => {
  mockDatabase(t, [
    {
      id: 'att-rgf',
      group: group.id,
      user: rgf.email,
      present: true,
      attendedMinutes: 40,
      totalMeetingMinutes: 50,
      attendanceDate: '2026-10-15',
    },
  ]);
  const result = await getAttendanceForDate.execute({
    input: { groupId: group.id, date: '2026-10-15' },
    context: { user: rgf },
  } as never);

  assert.deepEqual(result.members.map((member: any) => ({
    name: member.fullName,
    role: member.roleLabel,
    supervisor: member.supervisor,
    present: member.present,
    minutes: member.attendedMinutes,
  })), [
    { name: 'Richa Dewan', role: 'RGF', supervisor: false, present: true, minutes: 40 },
    { name: 'Nitya RGSF', role: 'RGSF', supervisor: false, present: null, minutes: 0 },
    { name: 'Geetha Nagaraju', role: null, supervisor: false, present: null, minutes: 0 },
  ]);
});

test('saved leave loads as leave for the member without attendance minutes', async (t) => {
  mockDatabase(t, [{
    id: 'att-leave', group: group.id, user: devotee.id,
    present: false, status: 'L', attendedMinutes: 0,
    totalMeetingMinutes: 60, attendanceDate: '2026-10-15',
  }]);
  const result = await getAttendanceForDate.execute({
    input: { groupId: group.id, date: '2026-10-15' }, context: { user: rgf },
  } as never);
  const member = result.members.find((row: any) => row.userDbId === devotee.id);
  assert.equal(member?.status, 'L');
  assert.equal(member?.present, false);
  assert.equal(member?.attendedMinutes, 0);
});

test('an RGSF in another group can be marked present as an ordinary member', async t => {
  const member = {
    id: 'visiting-rgsf-doc', userId: 'VISITING-RGSF', fullName: 'Member with a second BV role',
    status: 'Active', segment: 'PW', isBvMember: true, isBvSubFacilitator: true,
    bvGroupId: group.groupId, bvReportingFacilitatorId: rgf.userId,
  };
  const memberRow = { group: group.id, groupId: group.groupId, role: 'Member' };
  const formerRgf = {
    ...member, id: 'former-rgf', userId: 'FORMER-RGF', fullName: 'Former RGF',
    isBvSubFacilitator: false, isBvFacilitator: true, bvReportingFacilitatorId: 'FORMER-RGF',
  };
  const created = mockDatabase(t, [], {
    group: { segment: 'PW' },
    users: [member, formerRgf],
    otherGroups: [{ id: 'other-group-doc', groupId: 'OTHER-GROUP', segment: 'PW', subFacilitatorId: member.id }],
    memberships: [
      { ...memberRow, id: 'visiting-member', user: member.id, userId: member.userId },
      { ...memberRow, id: 'stale-member', user: formerRgf.id, userId: formerRgf.userId },
    ],
  });
  const changes: any[] = [];
  t.mock.method(sdk.Users, 'update', async input => { changes.push(input); });
  const context = { user: { ...rgf, segment: 'PW' } };
  const date = '2026-12-04';

  const roster = await getAttendanceForDate.execute({ input: { groupId: group.id, date }, context } as never);
  assert.equal(roster.members.find((row: any) => row.userId === member.userId)?.roleLabel, null);
  assert.ok(!roster.members.some((row: any) => row.userId === formerRgf.userId));

  await conductBvSession.execute({
    input: { bvslId: rgf.userId, groupId: group.id, sessionDate: date, presentUserIds: [member.id] },
    context,
  } as never);
  const saved = created.find(row => row.user === member.id);
  assert.equal(saved?.group, group.id);
  assert.equal(saved?.status, 'P');
  assert.ok(!created.some(row => row.user === formerRgf.id));

  const directory = await getBvslMembers.execute({ input: { bvslId: rgf.userId }, context } as never);
  assert.equal(directory.members.find((row: any) => row.userId === member.userId)?.isRgsf, false);
  const minutes = await recordBvAttendanceMinutes.execute({
    input: { userId: member.userId, entryDate: date, attendedMinutes: 40, sessionMinutes: 60 },
    context,
  } as never);
  assert.equal(minutes.pending, true);
  assert.deepEqual(changes, [{
    id: member.id,
    record: { pwPendingBvAttendance: { [date]: { attended: 40, session: 60, setBy: rgf.id } } },
  }]);
});

test('an RGF who is already a member is listed and saved once', async (t) => {
  const created = mockDatabase(t);
  const fixtureMember = {
    id: 'staff-rgf-membership',
    group: group.id,
    groupId: group.groupId,
    user: rgf.firebaseUid,
    userId: rgf.userId,
  };
  const membersTable = (sdk as any).BvGroupMembers;
  const original = membersTable.findAll;
  t.mock.method(membersTable, 'findAll', async (options: any) => {
    const result = await original(options);
    const extra = options?.filters?.group === group.id || options?.filters?.groupId?.in?.includes(group.groupId)
      ? [fixtureMember]
      : [];
    return { records: [...result.records, ...extra], hasMore: false };
  });

  const listed = await getAttendanceForDate.execute({
    input: { groupId: group.id, date: '2026-10-16' },
    context: { user: rgf },
  } as never);
  assert.equal(listed.members.filter((member: any) => member.fullName === rgf.fullName).length, 1);
  assert.equal(listed.members.find((member: any) => member.fullName === rgf.fullName).roleLabel, 'RGF');

  await conductBvSession.execute({
    input: {
      bvslId: rgf.userId,
      groupId: group.id,
      sessionDate: '2026-10-16',
      totalMeetingMinutes: 50,
      memberAttendance: [
        { userDbId: rgf.id, present: true, attendedMinutes: 25 },
        { userDbId: rgsf.id, present: true, attendedMinutes: 25 },
        { userDbId: devotee.id, present: false, attendedMinutes: 0 },
      ],
    },
    context: { user: { id: rgf.id, userId: rgf.userId, email: rgf.email } },
  } as never);

  const rgfRows = created.filter(record => record.user === rgf.id || record.user === rgf.firebaseUid);
  assert.equal(rgfRows.length, 1);
  assert.equal(rgfRows[0].present, true);
  assert.equal(rgfRows[0].attendedMinutes, 25);
});

test('saving attendance records the RGF and RGSF and ignores someone outside the group', async (t) => {
  const created = mockDatabase(t);
  const saved = await conductBvSession.execute({
    input: {
      bvslId: rgf.userId,
      groupId: group.id,
      sessionDate: '2026-10-15',
      totalMeetingMinutes: 50,
      memberAttendance: [
        { userDbId: devotee.id, present: true, attendedMinutes: 50 },
        { userDbId: rgf.id, present: true, attendedMinutes: 50 },
        { userDbId: rgsf.id, present: false, attendedMinutes: 0 },
        { userDbId: 'stranger', present: true, attendedMinutes: 50 },
      ],
    },
    context: { user: { id: rgf.id, userId: rgf.userId, email: rgf.email, fullName: rgf.fullName } },
  } as never);

  assert.equal(saved.success, true);
  assert.equal(saved.message.includes('2/3'), true);
  assert.deepEqual(created.map(record => ({
    user: record.user,
    present: record.present,
    attendedMinutes: record.attendedMinutes,
  })), [
    { user: devotee.id, present: true, attendedMinutes: 50 },
    { user: rgf.id, present: true, attendedMinutes: 50 },
    { user: rgsf.id, present: false, attendedMinutes: 0 },
  ]);
});

test('the supervisor is listed with a badge and their minutes are saved without a membership', async (t) => {
  const supervisor = {
    id: 'staff-supervisor-doc',
    userId: 'STAFF-SUPERVISOR',
    fullName: 'Madhava Supervisor',
    email: 'madhava@example.invalid',
    status: 'Active',
    isBvSupervisor: true,
  };
  const created = mockDatabase(t, [
    {
      id: 'att-supervisor',
      group: group.id,
      user: supervisor.id,
      present: true,
      attendedMinutes: 30,
      totalMeetingMinutes: 45,
      attendanceDate: '2026-10-15',
    },
  ], { users: [supervisor], group: { supervisorId: supervisor.id, supervisorUserId: supervisor.userId, supervisorName: supervisor.fullName } });

  const listed = await getAttendanceForDate.execute({
    input: { groupId: group.id, date: '2026-10-15' },
    context: { user: rgf },
  } as never);
  assert.deepEqual(listed.members.map((member: any) => ({
    name: member.fullName,
    role: member.roleLabel,
    supervisor: member.supervisor,
    minutes: member.attendedMinutes,
  })), [
    { name: 'Richa Dewan', role: 'RGF', supervisor: false, minutes: 0 },
    { name: 'Nitya RGSF', role: 'RGSF', supervisor: false, minutes: 0 },
    { name: 'Madhava Supervisor', role: null, supervisor: true, minutes: 30 },
    { name: 'Geetha Nagaraju', role: null, supervisor: false, minutes: 0 },
  ]);

  await conductBvSession.execute({
    input: {
      bvslId: rgf.userId,
      groupId: group.id,
      sessionDate: '2026-10-16',
      totalMeetingMinutes: 45,
      memberAttendance: [
        { userDbId: devotee.id, present: true, attendedMinutes: 45 },
        { userDbId: rgf.id, present: false, attendedMinutes: 0 },
        { userDbId: rgsf.id, present: false, attendedMinutes: 0 },
        { userDbId: supervisor.id, present: true, attendedMinutes: 20 },
        { userDbId: 'stranger', present: true, attendedMinutes: 45 },
      ],
    },
    context: { user: { id: rgf.id, userId: rgf.userId, email: rgf.email, fullName: rgf.fullName } },
  } as never);

  const supervisorRows = created.filter(record => record.user === supervisor.id);
  assert.equal(supervisorRows.length, 1);
  assert.equal(supervisorRows[0].present, true);
  assert.equal(supervisorRows[0].attendedMinutes, 20);
  assert.equal(supervisorRows[0].totalMeetingMinutes, 45);
  assert.equal(created.some(record => record.user === 'stranger'), false);
});

test('a supervisor recorded only on the RGF is not added to attendance', async (t) => {
  const supervisor = {
    id: 'reporting-supervisor-doc',
    userId: 'REPORTING-SUPERVISOR',
    fullName: 'Kesava Supervisor',
    status: 'Active',
    isBvSupervisor: true,
  };
  (rgf as { bvReportingSupervisorId?: string }).bvReportingSupervisorId = supervisor.id;
  t.after(() => {
    delete (rgf as { bvReportingSupervisorId?: string }).bvReportingSupervisorId;
  });
  mockDatabase(t, [], { users: [supervisor] });

  const listed = await getAttendanceForDate.execute({
    input: { groupId: group.id, date: '2026-10-17' },
    context: { user: rgf },
  } as never);
  assert.equal(listed.members.some((member: any) => member.fullName === supervisor.fullName), false);
  assert.equal(listed.members.some((member: any) => member.supervisor), false);
});
