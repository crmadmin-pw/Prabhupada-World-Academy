const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

function setup() {
  const auth = { currentUser: { uid: 'AdminA', getIdToken: async () => 'test-token' } };
  const pending = [];
  const modules = new Map();
  const load = file => {
    if (modules.has(file)) return modules.get(file);
    const out = { exports: {} };
    modules.set(file, out.exports);
    const source = fs.readFileSync(`src/lib/${file}.ts`, 'utf8');
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    new Function('require', 'module', 'exports', 'fetch', 'process', code)(
      name => name === './app-auth-sdk' ? { auth } : load(name.replace('./', '')),
      out, out.exports, (url, options) => new Promise(resolve => pending.push({ url, input: JSON.parse(options.body), resolve })),
      { env: { NODE_ENV: 'production' } },
    );
    return out.exports;
  };
  const sdk = load('app-endpoints-sdk');
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const reply = (index, value, status = 200, headers = {}) => pending[index].resolve({ ok: status === 200, status, json: async () => value, headers: { get: name => headers[name] || null } });
  return { sdk, auth, pending, flush, reply, load };
}

test('equivalent filters and concurrent consumers share one read; cached revisit has no network', async () => {
  const { sdk, pending, flush, reply } = setup();
  const a = sdk.queryEndpoint('getGuideDetailedReport', { date: '2026-09-07', guideId: 'ALL', segment: undefined });
  const b = sdk.queryEndpoint('getGuideDetailedReport', { guideId: 'ALL', date: '2026-09-07' });
  await flush();
  assert.equal(pending.length, 1);
  reply(0, { users: [{ name: 'Test' }] });
  const [first, second] = await Promise.all([a, b]);
  first.users[0].name = 'Changed locally';
  assert.equal(second.users[0].name, 'Test');
  assert.deepEqual(await sdk.queryEndpoint('getGuideDetailedReport', { guideId: 'ALL', date: '2026-09-07' }), second);
  assert.equal(pending.length, 1);
});

test('FOLK reports pick up late submissions even when a realtime update never arrives', async t => {
  const { sdk, pending, flush, reply } = setup();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const input = { segment: 'FOLK', date: '2026-12-13', reportType: 'daily', guideId: 'guide' };
  const missing = { segment: 'FOLK', startDate: input.date, endDate: input.date, guideId: 'guide' };
  const queries = [
    ['getGuideDetailedReport', input],
    ['getMissingSadhanaReport', missing],
    ['getGuideDetailedReport', { ...input, segment: 'PW' }],
  ];
  const reads = queries.map(([name, params]) => sdk.queryEndpoint(name, params));
  await flush();
  queries.forEach((_, i) => reply(i, { users: [{ submitted: false }] }, 200, {
    'X-Realtime-Token': 'report-' + i, 'X-Realtime-Version': '0001',
  }));
  await Promise.all(reads);
  now += 59_000;
  assert.equal(sdk.isEndpointQueryFresh(...queries[0]), true);
  now += 1_000;
  assert.equal(sdk.isEndpointQueryFresh(...queries[0]), false);
  assert.equal(sdk.isEndpointQueryFresh(...queries[1]), false);
  assert.equal(sdk.isEndpointQueryFresh(...queries[2]), true);
  const reopened = sdk.queryEndpoint(...queries[0]);
  await flush();
  assert.equal(pending.length, 4);
  reply(3, { users: [{ submitted: true }] }, 200, { 'X-Realtime-Token': 'report-0', 'X-Realtime-Version': '0002' });
  assert.equal((await reopened).users[0].submitted, true);
  assert.equal(sdk.isEndpointQueryFresh(...queries[0]), true);
  sdk.receiveEndpointRevision('report-0', '0003');
  assert.equal(sdk.isEndpointQueryFresh(...queries[0]), false);
});

test('saving Sadhana makes the previously empty form response stale for the same date', async () => {
  const { sdk, pending, flush, reply } = setup();
  const input = { userId: 'member-a', entryDate: '2026-10-25' };
  const initial = sdk.getSadhanaFormData(input);
  await flush();
  reply(0, { exists: false, entry: null, fields: [] });
  await initial;
  assert.equal(sdk.isEndpointQueryFresh('getSadhanaFormData', input), true);

  sdk.invalidateMemberHomeQueries();
  assert.equal(sdk.isEndpointQueryFresh('getSadhanaFormData', input), false);

  const reopened = sdk.getSadhanaFormData(input);
  await flush();
  assert.equal(pending.length, 2);
  reply(1, { exists: true, entry: { fieldValues: { chanting: 16 } }, fields: [] });
  assert.equal((await reopened).entry.fieldValues.chanting, 16);
});

test('committed query revisions invalidate exact reads without discarding unrelated in-flight queries', async () => {
  const { sdk, pending, flush, reply } = setup();
  const meeting = sdk.queryEndpoint('getMeetings', { department: 'PW' });
  const sadhana = sdk.queryEndpoint('getGuideDetailedReport', { guideId: 'ALL' });
  await flush();
  sdk.invalidateEndpointQueryKeys([sdk.queryCacheKey('getGuideDetailedReport', { guideId: 'ALL' })]);
  reply(0, { meetings: [] }); reply(1, { users: ['obsolete'] });
  await Promise.all([meeting, sadhana]);
  assert.ok(sdk.isEndpointQueryFresh('getMeetings', { department: 'PW' }));
  assert.equal(sdk.getEndpointCacheSnapshot('getGuideDetailedReport', { guideId: 'ALL' }), undefined);
  const a = sdk.updateMeeting({ meetingId: 'test' });
  const b = sdk.updateMeeting({ meetingId: 'test' });
  await flush();
  assert.equal(pending.length, 4);
  reply(2, { success: true }); reply(3, { success: true });
  await Promise.all([a, b]);
  assert.ok(sdk.getEndpointCacheSnapshot('getMeetings', { department: 'PW' }), 'mutation responses do not broadcast broad cache invalidations');
});

test('assigning a reading-group member refreshes that card without clearing unrelated queries', async () => {
  const { sdk, pending, flush, reply } = setup();
  const groups = sdk.queryEndpoint('getBvslGroups', { bvslId: 'ALL' });
  const meetings = sdk.queryEndpoint('getMeetings', { department: 'PW' });
  await flush();
  reply(0, { groups: [{ id: 'g', memberCount: 0 }] }, 200, { 'X-Realtime-Token': 'groups-token', 'X-Realtime-Version': '0001' });
  reply(1, { meetings: [] });
  await Promise.all([groups, meetings]);
  const assigned = sdk.approveAndAssignBvMember({ registrationId: 'reg', groupId: 'g' });
  await flush();
  assert.equal(pending.length, 3);
  reply(2, { success: true });
  await assigned;
  assert.equal(sdk.isEndpointQueryFresh('getBvslGroups', { bvslId: 'ALL' }), false);
  assert.equal(sdk.getEndpointCacheSnapshot('getBvslGroups', { bvslId: 'ALL' }).data.groups[0].memberCount, 0);
  assert.equal(sdk.getEndpointQueryRevision('getBvslGroups', { bvslId: 'ALL' }), 1);
  assert.ok(sdk.isEndpointQueryFresh('getMeetings', { department: 'PW' }));
  const approvalOnly = sdk.approveAndAssignBvMember({ registrationId: 'reg' });
  await flush();
  reply(3, { success: true });
  await approvalOnly;
  assert.equal(sdk.getEndpointQueryRevision('getBvslGroups', { bvslId: 'ALL' }), 1);
  assert.equal(sdk.getEndpointQueryRevision('getMeetings', { department: 'PW' }) || 0, 0);
});

test('an older in-flight response cannot roll back a reconciled query watermark', async () => {
  const { sdk, pending, flush, reply } = setup();
  const headers = version => ({ 'X-Realtime-Token': 'meeting-token', 'X-Realtime-Version': version });
  const first = sdk.queryEndpoint('getMeetings', {});
  await flush(); reply(0, { value: 1 }, 200, headers('0001')); await first;
  const old = sdk.queryEndpoint('getMeetings', { bypassCache: true });
  await flush();
  sdk.receiveEndpointRevision('meeting-token', '0003');
  const fresh = sdk.queryEndpoint('getMeetings', {});
  await flush(); reply(2, { value: 3 }, 200, headers('0003')); await fresh;
  reply(1, { value: 2 }, 200, headers('0002')); await old;
  assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', {}).data.value, 3);
  assert.ok(sdk.isEndpointQueryFresh('getMeetings', {}));
  assert.equal(sdk.getEndpointQueryRevision('getMeetings', {}), 1);
});

test('display-only profile updates keep cached queries; identity and authorization changes drop them', async () => {
  const { sdk, pending, flush, reply, load } = setup();
  const { dashboardScope } = load('dashboardScope');
  const profile = {
    userId: 'user-1',
    email: 'member@example.com',
    fullName: 'Devotee',
    phone: '999',
    guideName: 'Guide One',
    residencyName: 'Mayapur',
    bvGroupName: 'Group',
    bvReportingFacilitatorName: 'Facilitator',
    ashrayLevel: 'Sevak',
    folkResidencyCustomId: 'RES-001',
    pendingRoleNotice: null,
    lastLoginAt: '2026-10-01T00:00:00Z',
    role: 'USER',
    roles: ['USER'],
    status: 'ACTIVE',
    segment: 'PW',
    selectedGuideId: 'guide-1',
    guide: { id: 'guide-1', fullName: 'Guide One', email: 'guide@example.com' },
    selectedFolkResidency: 'res-1',
    folkResidencies: [{ id: 'res-1', residencyName: 'Mayapur', residencyId: 'RES-001' }],
    bvGroupId: null,
    isBvAdmin: false,
  };
  const displayOnly = {
    ...profile,
    fullName: 'New Name',
    phone: '111',
    guideName: 'Renamed Guide',
    residencyName: 'Vrindavan',
    bvGroupName: 'Renamed Group',
    bvReportingFacilitatorName: 'New Facilitator',
    ashrayLevel: 'Sadhaka',
    folkResidencyCustomId: 'RES-999',
    pendingRoleNotice: 'Welcome',
    lastLoginAt: '2026-10-11T00:00:00Z',
    email: 'Member@Example.com',
    role: 'user',
    roles: [{ role: 'user', label: 'Member' }],
    status: 'Active',
    segment: 'pw',
    guide: { id: 'guide-1', fullName: 'Renamed Guide', email: 'guide@example.com' },
    folkResidencies: [{ residencyName: 'Vrindavan', id: 'res-1', residencyId: 'RES-999' }],
    bvGroupId: '',
    isBvAdmin: undefined,
  };
  assert.equal(dashboardScope(profile, 'uid-1'), dashboardScope(displayOnly, ' uid-1 '));
  assert.equal(
    dashboardScope({ ...profile, email: null, selectedGuideId: null, folkResidencies: [] }, 'uid-1'),
    dashboardScope({ ...profile, email: undefined, selectedGuideId: '', folkResidencies: undefined }, 'uid-1'),
  );
  assert.notEqual(dashboardScope(profile, 'uid-1'), dashboardScope(profile, 'uid-2'));
  assert.notEqual(dashboardScope(profile, 'uid-1'), dashboardScope({ ...profile, role: 'GUIDE' }, 'uid-1'));
  assert.notEqual(dashboardScope(profile, 'uid-1'), dashboardScope({ ...profile, status: 'REJECTED' }, 'uid-1'));
  assert.notEqual(dashboardScope(profile, 'uid-1'), dashboardScope({ ...profile, selectedGuideId: 'guide-2', guide: { id: 'guide-2', fullName: 'Guide One' } }, 'uid-1'));
  assert.notEqual(dashboardScope(profile, 'uid-1'), dashboardScope({ ...profile, bvGroupId: 'group-1' }, 'uid-1'));

  const useScope = (next, identity = 'uid-1') => sdk.setEndpointPermissionScope(dashboardScope(next, identity));
  const loadMeetings = async () => {
    const before = pending.length;
    const request = sdk.queryEndpoint('getMeetings', { department: 'PW', bypassCache: true });
    await flush();
    assert.equal(pending.length, before + 1);
    reply(before, { meetings: ['kept'] });
    assert.deepEqual(await request, { meetings: ['kept'] });
  };

  useScope(profile);
  const meetings = sdk.queryEndpoint('getMeetings', { department: 'PW' });
  const report = sdk.queryEndpoint('getGuideDetailedReport', { guideId: 'ALL' });
  await flush();
  reply(0, { meetings: ['kept'] });
  reply(1, { users: ['kept'] });
  await Promise.all([meetings, report]);

  useScope(displayOnly);
  assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { department: 'PW' }).data.meetings[0], 'kept');
  assert.equal(sdk.isEndpointQueryFresh('getGuideDetailedReport', { guideId: 'ALL' }), true);
  const revisit = sdk.queryEndpoint('getMeetings', { department: 'PW' });
  await flush();
  assert.equal(pending.length, 2);
  assert.deepEqual(await revisit, { meetings: ['kept'] });

  const dropped = async (next, identity) => {
    useScope(next, identity);
    assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { department: 'PW' }), undefined);
    assert.equal(sdk.getEndpointCacheSnapshot('getGuideDetailedReport', { guideId: 'ALL' }), undefined);
    useScope(profile);
    assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { department: 'PW' }), undefined);
    await loadMeetings();
  };
  await dropped({ ...profile, role: 'GUIDE' });
  await dropped({ ...profile, status: 'PENDING_APPROVAL' });
  await dropped({ ...profile, selectedGuideId: 'guide-2' });
  await dropped({ ...profile, bvReportingFacilitatorId: 'fac-2' });
  await dropped(profile, 'uid-2');
});

test('identity and role changes isolate caches and prevent old responses repopulating them', async () => {
  const { sdk, auth, pending, flush, reply } = setup();
  const first = sdk.queryEndpoint('getMeetings', { department: 'PW' });
  await flush();
  sdk.setEndpointPermissionScope('guide');
  reply(0, { meetings: ['admin-only'] }); await first;
  assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { department: 'PW' }), undefined);
  const second = sdk.queryEndpoint('getMeetings', { department: 'PW' });
  await flush(); reply(1, { meetings: ['own'] }); await second;
  auth.currentUser.uid = 'admina';
  assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { department: 'PW' }), undefined, 'Firebase IDs are case sensitive');
});

test('failed authorization removes cached data; failed reads can be retried', async () => {
  const { sdk, pending, flush, reply } = setup();
  const first = sdk.queryEndpoint('getMeetings', {});
  await flush(); reply(0, { meetings: ['old'] }); await first;
  const refresh = sdk.queryEndpoint('getMeetings', { bypassCache: true });
  await flush(); reply(1, { message: 'Forbidden' }, 403);
  await assert.rejects(refresh, error => error.status === 403);
  assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', {}), undefined);
  const retry = sdk.queryEndpoint('getMeetings', {});
  await flush(); reply(2, { meetings: [] });
  assert.deepEqual(await retry, { meetings: [] });
});

test('active consumers retain revisions through cache churn, then release subscriptions', async () => {
  const { sdk, pending, flush, reply } = setup();
  const key = sdk.queryCacheKey('getMeetings', { page: 'visible' });
  const releaseA = sdk.retainEndpointQuery(key);
  const releaseB = sdk.retainEndpointQuery(key);
  const load = async page => {
    const request = sdk.queryEndpoint('getMeetings', { page });
    await flush();
    reply(pending.length - 1, { page }, 200, { 'X-Realtime-Token': `token-${page}`, 'X-Realtime-Version': '0001' });
    await request;
  };
  await load('visible');
  for (let page = 0; page < 260; page++) await load(page);
  releaseA(); releaseA();
  assert.ok(sdk.getEndpointRealtimeTokens().includes('token-visible'), 'another mounted consumer still retains the query');
  sdk.receiveEndpointRevision('token-visible', '0002');
  assert.equal(sdk.isEndpointQueryFresh('getMeetings', { page: 'visible' }), false);
  assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { page: 'visible' }).data.page, 'visible');
  releaseB();
  assert.equal(sdk.getEndpointRealtimeTokens().includes('token-visible'), false);
  assert.ok(sdk.getEndpointRealtimeTokens().length <= 250);
});

test('approving a member drops the cached directory so the next read cannot reuse it', async () => {
  const { sdk, pending, flush, reply } = setup();
  const headers = { 'X-Realtime-Token': 'directory-token', 'X-Realtime-Version': '0001' };
  const directory = sdk.queryEndpoint('getGuideUsers', { guideId: 'ALL', statusFilter: 'all' });
  await flush();
  reply(0, { users: [{ userId: 'existing', fullName: 'Existing' }] }, 200, headers);
  await directory;
  assert.equal(sdk.isEndpointQueryFresh('getGuideUsers', { guideId: 'ALL', statusFilter: 'all' }), true);
  const stale = sdk.queryEndpoint('getGuideUsers', { guideId: 'ALL', statusFilter: 'all', bypassCache: true });
  await flush();
  const approval = sdk.approveUser({ userId: 'new-member' });
  await flush();
  reply(pending.length - 1, { success: true });
  await approval;
  assert.equal(sdk.isEndpointQueryFresh('getGuideUsers', { guideId: 'ALL', statusFilter: 'all' }), false, 'approval must not leave the pre-approval directory fresh');
  const refreshed = sdk.queryEndpoint('getGuideUsers', { guideId: 'ALL', statusFilter: 'all' });
  await flush();
  reply(pending.length - 1, { users: [{ userId: 'new-member', fullName: 'New Devotee' }] }, 200, headers);
  assert.deepEqual(await refreshed, { users: [{ userId: 'new-member', fullName: 'New Devotee' }] });
  reply(1, { users: [{ userId: 'existing', fullName: 'Existing' }] }, 200, headers);
  await stale;
  assert.equal(sdk.getEndpointCacheSnapshot('getGuideUsers', { guideId: 'ALL', statusFilter: 'all' }).data.users[0].fullName, 'New Devotee');
});

test('the profile read that produced a new authority scope is carried across with its realtime registration', async () => {
  const { sdk, pending, flush, reply, load } = setup();
  const { dashboardScope } = load('dashboardScope');
  const events = [];
  globalThis.window = { dispatchEvent: event => { events.push(event); return true; } };
  try {
    const email = 'member@example.com';
    sdk.setEndpointPermissionScope(dashboardScope(null, 'AdminA'));
    const profileRead = sdk.queryEndpoint('getUserProfile', { email, _nocache: true });
    const meetings = sdk.queryEndpoint('getMeetings', { department: 'PW' });
    await flush();
    reply(0, { user: { userId: 'user-1', role: 'ADMIN', status: 'Active' } }, 200, { 'X-Realtime-Token': 'profile-token', 'X-Realtime-Version': '0005' });
    reply(1, { meetings: [] }, 200, { 'X-Realtime-Token': 'meetings-token', 'X-Realtime-Version': '0005' });
    await Promise.all([profileRead, meetings]);
    const previousKey = sdk.queryCacheKey('getUserProfile', { email, _nocache: true });
    assert.deepEqual(sdk.getEndpointRealtimeTokens(), ['meetings-token', 'profile-token']);

    events.length = 0;
    sdk.setEndpointPermissionScope(dashboardScope({ userId: 'user-1', role: 'ADMIN', status: 'Active', email }, 'AdminA'), [previousKey]);
    const nextKey = sdk.queryCacheKey('getUserProfile', { email });
    assert.notEqual(nextKey, previousKey);
    assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { department: 'PW' }), undefined, 'other reads are re-authorized under the new scope');
    assert.equal(sdk.getEndpointCacheSnapshot('getUserProfile', { email }).data.user.role, 'ADMIN');
    assert.equal(sdk.isEndpointQueryFresh('getUserProfile', { email }), true);
    assert.deepEqual(sdk.getEndpointRealtimeTokens(), ['profile-token'], 'the profile keeps its realtime subscription');
    assert.deepEqual(sdk.getRealtimeEndpointNames(['profile-token']), ['getUserProfile']);
    assert.equal(events.length, 1);
    assert.equal(events[0].detail.identityChanged, true);
    assert.deepEqual(events[0].detail.retained, { [previousKey]: nextKey });

    // A later profile revision still reaches the carried-over key.
    events.length = 0;
    sdk.receiveEndpointRevision('profile-token', '0009');
    assert.deepEqual(events[0].detail.keys, [nextKey]);
    assert.equal(sdk.isEndpointQueryFresh('getUserProfile', { email }), false);

    // A different signed-in user carries nothing across.
    sdk.setEndpointPermissionScope(dashboardScope({ userId: 'user-2', role: 'USER', status: 'Active' }, 'AdminB'));
    assert.deepEqual(sdk.getEndpointRealtimeTokens(), []);
    assert.equal(sdk.getEndpointCacheSnapshot('getUserProfile', { email }), undefined);
  } finally {
    delete globalThis.window;
  }
});

test('an evicted in-flight request cannot overwrite the same query after re-registration', async () => {
  const { sdk, pending, flush, reply } = setup();
  const old = sdk.queryEndpoint('getMeetings', { page: 'evicted' });
  await flush();
  for (let page = 0; page < 251; page++) {
    const read = sdk.queryEndpoint('getMeetings', { page });
    await flush(); reply(pending.length - 1, { page }); await read;
  }
  const fresh = sdk.queryEndpoint('getMeetings', { page: 'evicted' });
  await flush(); reply(pending.length - 1, { value: 'fresh' }); await fresh;
  reply(0, { value: 'obsolete' }); await old;
  assert.equal(sdk.getEndpointCacheSnapshot('getMeetings', { page: 'evicted' }).data.value, 'fresh');
});

test('BV matrices expire even if they missed a realtime update', async t => {
  const { sdk, flush, reply } = setup();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const input = { segment: 'PW', groupId: 'group' };
  const name = 'getBvSessionMatrix';
  const report = sdk.queryEndpoint(name, input);
  await flush();
  reply(0, { attendance: {} }, 200, { 'X-Realtime-Token': 'matrix', 'X-Realtime-Version': '0001' });
  await report;
  assert.equal(sdk.isEndpointQueryFresh(name, input), true);
  now += 61_000;
  assert.equal(sdk.isEndpointQueryFresh(name, input), false);
});
