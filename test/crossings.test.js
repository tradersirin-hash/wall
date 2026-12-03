import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LedgerError, RecordType, statementHash } from '../src/engine/index.js';
import { createJira } from '../src/server/jira.js';
import { createMemoryStore } from '../src/server/store.js';
import { WallError, acknowledgementStatement, createWallService } from '../src/server/walls.js';
import { USERS, baseRoutes, fakeJira } from './fixtures/rest.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SUBJECT = 'Project Falcon: proposed acquisition';

async function setup() {
  const routes = { ...baseRoutes(), 'GET /rest/api/3/auditing/record?*': { total: 0, records: [] } };
  const fake = fakeJira({ routes });
  const store = createMemoryStore();
  let t = new Date('2026-12-04T09:00:00.000Z').getTime();
  const time = { now: () => new Date(t).toISOString(), advance: (ms) => (t += ms) };
  const service = createWallService({ jira: createJira(fake.request), store, now: time.now, appAccountId: async () => 'u-wall' });
  await service.raiseWall({ projectKey: 'FALCON', subject: SUBJECT, codeName: 'Falcon', by: 'u-eli' });
  time.advance(HOUR);
  const walledActors = () => routes['GET /rest/api/3/project/FALCON/role/10100?excludeInactiveUsers=false'].actors.map((a) => a.actorUser?.accountId).filter(Boolean);
  return { routes, fake, store, time, service, walledActors };
}

const rejectsWith = (promise, code) => assert.rejects(promise, (e) => (e instanceof WallError || e instanceof LedgerError) && e.code === code);

test('the crossing role is a Browse role that does not administer the project', async () => {
  const { service } = await setup();
  const view = await service.wallView('10400', { by: 'u-eli' });
  assert.deepEqual(view.tiers.roles, [{ roleId: '10100', roleName: 'Walled' }], 'Administrators also administers the project, so it is not offered');
  assert.deepEqual(view.crossingRole, { roleId: '10100', roleName: 'Walled' });
  await rejectsWith(service.setCrossingRole('10400', { roleId: '10002', by: 'u-eli' }), 'bad-role');
  assert.deepEqual(await service.setCrossingRole('10400', { roleId: '10100', by: 'u-eli' }), { roleId: '10100', roleName: 'Walled' });
});

test('an admin brings a person over the wall: Wall adds them to the role and records it', async () => {
  const { service, store, walledActors } = await setup();
  const result = await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Reviews the tax structure.', fn: 'Tax adviser', expiresAt: '2027-01-31', by: 'u-eli' });
  assert.equal(result.addedToRole, true);
  assert.ok(walledActors().includes('u-kim'));
  const crossing = (await store.readLedger('10400')).find((r) => r.data.crossingId === result.crossingId);
  assert.equal(crossing.type, RecordType.CROSSING_GRANTED);
  assert.deepEqual(crossing.data.route, { kind: 'role', roleId: '10100', roleName: 'Walled' });
  assert.equal(crossing.data.approverAccountId, 'u-eli');
  assert.equal(crossing.data.expiresAt, '2027-01-31T23:59:59.000Z');
  const view = await service.wallView('10400', { by: 'u-eli' });
  assert.equal(view.drift.unrecorded.length, 0, 'the new crossing is recorded');
  assert.equal(view.crossings.find((c) => c.accountId === 'u-kim').status, 'awaiting-acknowledgement');
});

test('nobody approves their own crossing, and nothing is touched when the input is wrong', async () => {
  const { service, fake } = await setup();
  await rejectsWith(service.grantCrossing('10400', { accountId: 'u-eli', reason: 'Myself.', by: 'u-eli' }), 'self-approval');
  await rejectsWith(service.grantCrossing('10400', { accountId: 'u-bea', reason: 'Again.', by: 'u-eli' }), 'already-open');
  await rejectsWith(service.grantCrossing('10400', { accountId: 'u-kim', reason: 'x', by: 'u-eli' }), 'missing-field');
  await rejectsWith(service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Needed.', expiresAt: '2020-01-01', by: 'u-eli' }), 'bad-expiry');
  assert.ok(!fake.calls.some((c) => c.startsWith('POST /rest/api/3/project/FALCON/role')), 'Jira was not changed');
});

test('ending a crossing removes the person from the role and records the end', async () => {
  const { service, store, walledActors } = await setup();
  const { crossingId } = await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Reviews the tax structure.', by: 'u-eli' });
  const ended = await service.endCrossing('10400', { crossingId, by: 'u-eli', note: 'Review finished.' });
  assert.equal(ended.removedFromRole, true);
  assert.ok(!walledActors().includes('u-kim'));
  const last = (await store.readLedger('10400')).pop();
  assert.equal(last.type, RecordType.CROSSING_ENDED);
  assert.equal(last.data.cause, 'removed');
  await rejectsWith(service.endCrossing('10400', { crossingId, by: 'u-eli' }), 'not-open');
});

test('the hourly check ends expired crossings granted through the role', async () => {
  const { service, store, time, walledActors } = await setup();
  await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Short engagement.', expiresAt: '2026-12-05T12:00:00Z', by: 'u-eli' });
  time.advance(2 * DAY);
  const checkedAt = time.now();
  const [result] = await service.checkWalls();
  assert.equal(result.expired, 1);
  assert.ok(!walledActors().includes('u-kim'));
  const ended = (await store.readLedger('10400')).find((r) => r.type === RecordType.CROSSING_ENDED);
  assert.equal(ended.data.cause, 'expired');
  assert.equal(ended.data.endedAt, checkedAt, 'access ceased when Wall removed it, not at the planned end');
  assert.match(ended.data.note, /Planned end 2026-12-05T12:00:00.000Z/);
  assert.equal(ended.by, 'u-wall');
});

test('an unrecorded crossing is recorded after the fact, with the time from the audit log', async () => {
  const { service, routes, time } = await setup();
  routes['GET /rest/api/3/group/member?groupId=g-deal&includeInactiveUsers=true&startAt=2&maxResults=50'].values.push(USERS['u-ada']);
  const at = time.now();
  routes['GET /rest/api/3/auditing/record?*'] = {
    total: 1,
    records: [{ id: 9, summary: 'User added to group', created: at.replace('Z', '+0000'), authorAccountId: 'u-ada', objectItem: { name: 'falcon-deal-team', typeName: 'GROUP' }, associatedItems: [{ id: 'key-ada', name: 'key-ada', typeName: 'USER' }] }],
  };
  routes['GET /rest/api/3/user/bulk/migration?key=key-ada'] = [{ key: 'key-ada', accountId: 'u-ada' }];
  time.advance(HOUR);
  await rejectsWith(service.recordCrossing('10400', { accountId: 'u-ada', reason: 'Group counsel.', by: 'u-ada' }), 'self-approval');
  const recorded = await service.recordCrossing('10400', { accountId: 'u-ada', reason: 'Reviews the deal as group counsel.', by: 'u-eli' });
  assert.equal(recorded.obtainedAt, at);
  assert.equal(recorded.attributed, true);
  const view = await service.wallView('10400', { by: 'u-eli' });
  assert.equal(view.drift.unrecorded.length, 0);
  await rejectsWith(service.recordCrossing('10400', { accountId: 'u-kim', reason: 'Not inside.', by: 'u-eli' }), 'not-unrecorded');
});

test('the panel shows a person only their own crossing, and they acknowledge it', async () => {
  const { service, store } = await setup();
  assert.deepEqual(await service.panelState({ projectId: '99999', by: 'u-kim' }), { walled: false });
  const none = await service.panelState({ projectId: '10400', by: 'u-kim' });
  assert.equal(none.walled, true);
  assert.equal(none.crossing, null);
  const { crossingId } = await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Reviews the tax structure.', by: 'u-eli' });
  const before = await service.panelState({ projectId: '10400', by: 'u-kim' });
  assert.equal(before.crossing.status, 'awaiting-acknowledgement');
  assert.equal(before.statement, acknowledgementStatement(SUBJECT));
  const ack = await service.acknowledge({ projectId: '10400', by: 'u-kim' });
  assert.equal(ack.crossingId, crossingId);
  assert.equal((await service.panelState({ projectId: '10400', by: 'u-kim' })).crossing.status, 'active');
  const record = (await store.readLedger('10400')).pop();
  assert.equal(record.by, 'u-kim');
  assert.equal(record.data.statementHash, statementHash(acknowledgementStatement(SUBJECT)));
  assert.deepEqual(await service.acknowledge({ projectId: '10400', by: 'u-kim' }), ack, 'acknowledging twice changes nothing');
  await rejectsWith(service.acknowledge({ projectId: '10400', by: 'u-ivo' }), 'no-crossing');
});
