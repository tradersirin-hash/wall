import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJira } from '../src/server/jira.js';
import { createMemoryStore } from '../src/server/store.js';
import { WallError, createWallService } from '../src/server/walls.js';
import { USERS, baseRoutes, fakeJira } from './fixtures/rest.js';

const HOUR = 60 * 60 * 1000;

async function setup() {
  const routes = {
    ...baseRoutes(),
    'GET /rest/api/3/auditing/record?*': { total: 0, records: [] },
    'GET /rest/api/3/user/bulk?*': (key) => ({ values: [...key.matchAll(/accountId=([^&]+)/g)].map((m) => USERS[decodeURIComponent(m[1])]).filter(Boolean) }),
    'GET /rest/api/3/user/search?query=Kim&maxResults=10': [USERS['u-kim']],
    'GET /rest/api/3/user/search?query=a&maxResults=10': [USERS['u-ada'], USERS['u-dan']],
    'GET /rest/api/3/user/search?query=Nobody&maxResults=10': [],
    'GET /rest/api/3/user?accountId=*': (key) => USERS[decodeURIComponent(key.split('accountId=')[1])] ?? null,
  };
  const store = createMemoryStore();
  let t = new Date('2026-12-07T09:00:00.000Z').getTime();
  const time = { now: () => new Date(t).toISOString(), advance: (ms) => (t += ms) };
  const service = createWallService({ jira: createJira(fakeJira({ routes }).request), store, now: time.now, appAccountId: async () => 'u-wall' });
  await service.raiseWall({ projectKey: 'FALCON', subject: 'Project Falcon: proposed acquisition', codeName: 'Falcon', by: 'u-eli' });
  time.advance(HOUR);
  return { service, time, routes };
}

const rejectsWith = (promise, code) => assert.rejects(promise, (e) => e instanceof WallError && e.code === code);

test('who knows: every insider with since, until, reason, route and approver, by name', async () => {
  const { service, time } = await setup();
  const before = time.now();
  time.advance(60 * 1000);
  await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Reviews the tax structure.', fn: 'Tax adviser', by: 'u-eli' });
  const now = await service.whoKnows('falcon');
  assert.equal(now.insideInformation, 'Project Falcon: proposed acquisition');
  assert.equal(now.ledgerVerified, true);
  const kim = now.insiders.find((i) => i.accountId === 'u-kim');
  assert.deepEqual({ name: kim.name, through: kim.through, approvedBy: kim.approvedBy, function: kim.function }, { name: 'Kim', through: 'role "Walled"', approvedBy: 'Eli', function: 'Tax adviser' });
  assert.equal(now.insiders.find((i) => i.accountId === 'u-bea').reason, 'Held access when the wall was raised');
  const earlier = await service.whoKnows('FALCON', { at: before });
  assert.ok(!earlier.insiders.some((i) => i.accountId === 'u-kim'), 'as of before the crossing, Kim was not inside');
  await rejectsWith(service.whoKnows('OPS'), 'no-wall');
});

test('check a person before sharing: outside, pending, recorded', async () => {
  const { service } = await setup();
  const outside = await service.checkPerson('FALCON', { person: 'Kim' });
  assert.equal(outside.verdict, 'outside');
  assert.match(outside.advice, /^Kim is outside the wall\. Do not share FALCON work/);
  await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Reviews the tax structure.', by: 'u-eli' });
  assert.equal((await service.checkPerson('FALCON', { person: 'u-kim' })).verdict, 'inside-pending');
  await service.acknowledge({ projectId: '10400', by: 'u-kim' });
  const inside = await service.checkPerson('FALCON', { person: 'u-kim' });
  assert.equal(inside.verdict, 'inside-recorded');
  assert.deepEqual(inside.through, ['role "Walled"']);
  await rejectsWith(service.checkPerson('FALCON', { person: 'a' }), 'ambiguous-person');
  await rejectsWith(service.checkPerson('FALCON', { person: 'Nobody' }), 'no-person');
});

test('drift summary for Rovo names admins who could let themselves in', async () => {
  const { service } = await setup();
  const drift = await service.driftSummary('FALCON', { by: 'u-eli' });
  assert.equal(drift.status, 'intact');
  assert.deepEqual(drift.adminsWhoCouldLetThemselvesIn, ['Ada']);
  assert.equal(drift.ledgerVerified, true);
});

test('a crossing request never grants by itself; an admin approves or declines it', async () => {
  const { service } = await setup();
  const request = await service.requestCrossing('FALCON', { person: 'Kim', reason: 'Needs the valuation model.', until: '2027-01-31', by: 'u-bea' });
  assert.equal(request.status, 'pending');
  assert.equal((await service.checkPerson('FALCON', { person: 'u-kim' })).verdict, 'outside', 'nothing granted yet');
  const pending = await service.listRequests('10400');
  assert.deepEqual(pending.map((r) => [r.name, r.requestedByName, r.expiresAt]), [['Kim', 'Bea', '2027-01-31T23:59:59.000Z']]);
  const decided = await service.decideRequest('10400', { requestId: request.requestId, approve: true, by: 'u-eli' });
  assert.equal(decided.approved, true);
  assert.equal((await service.checkPerson('FALCON', { person: 'u-kim' })).verdict, 'inside-pending');
  assert.deepEqual(await service.listRequests('10400'), []);
  await rejectsWith(service.requestCrossing('FALCON', { person: 'u-kim', reason: 'Again.', by: 'u-bea' }), 'already-open');
  await rejectsWith(service.requestCrossing('FALCON', { person: 'u-ada', reason: 'x', by: 'u-bea' }), 'no-reason');
  const second = await service.requestCrossing('FALCON', { person: 'u-ada', reason: 'Board member.', by: 'u-bea' });
  assert.deepEqual(await service.decideRequest('10400', { requestId: second.requestId, approve: false, by: 'u-eli' }), { requestId: second.requestId, approved: false });
  await rejectsWith(service.decideRequest('10400', { requestId: second.requestId, approve: true, by: 'u-eli' }), 'no-request');
});

test('the export view gives the template CSV, the evidence CSV and what to fix first', async () => {
  const { service } = await setup();
  await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Reviews the tax structure.', fn: 'Tax adviser', by: 'u-eli' });
  const out = await service.exportLists('10400', { by: 'u-eli' });
  assert.match(out.layout, /2026\/1291/);
  assert.equal(out.rows, 7);
  assert.ok(out.insiderCsv.includes('Function and reason for being insider'));
  assert.ok(out.insiderCsv.includes('Tax adviser. Reviews the tax structure.'));
  assert.ok(out.evidenceCsv.includes('Ledger head SHA-256'));
  assert.ok(out.evidenceCsv.includes(',Kim,'), 'names resolved for the evidence file');
  assert.deepEqual(out.warnings.map((w) => w.code).sort(), ['names-missing', 'unacknowledged']);
  assert.match(out.fileStem, /^FALCON-insider-list-2026-12-07$/);
});

test('engagement is read for the people who can see the project', async () => {
  const { service } = await setup();
  const asked = [];
  const request = async (query, variables, operationName) => {
    asked.push(`${operationName}:${variables.userId ?? variables.spaceAri}`);
    return { data: {} };
  };
  const result = await service.engagementFor('10400', { request, cloudId: 'cloud-1', by: 'u-eli' });
  assert.equal(result.callerInside, true);
  assert.equal(result.checked, 6, 'the six people inside; apps are left out');
  assert.ok(asked.includes('wall_spaceTeams:ari:cloud:jira:cloud-1:project/10400'));
});

test('deleting a wall also drops its pending requests', async () => {
  const { service } = await setup();
  await service.requestCrossing('FALCON', { person: 'Kim', reason: 'Needs the model.', by: 'u-bea' });
  await service.deleteWall('10400', { confirmKey: 'FALCON', by: 'u-eli' });
  assert.deepEqual(await service.listRequests('10400'), []);
});
