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

test('a renamed person is found by the new name before Jira user search catches up', async () => {
  const { service, routes } = await setup();
  const granted = await service.grantCrossing('10400', { accountId: 'u-kim', reason: 'Reviews the tax structure.', by: 'u-eli' });
  assert.equal(granted.name, 'Kim', 'the grant answers with the current name');
  // Kim is now "Kim Lee"; the search index still has the old name.
  const bulk = routes['GET /rest/api/3/user/bulk?*'];
  routes['GET /rest/api/3/user/bulk?*'] = (key) => ({ values: bulk(key).values.map((u) => (u.accountId === 'u-kim' ? { ...u, displayName: 'Kim Lee' } : u)) });
  routes['GET /rest/api/3/user/search?query=Kim%20Lee&maxResults=10'] = [];
  routes['GET /rest/api/3/user/search?query=kim%20lee&maxResults=10'] = [];
  const check = await service.checkPerson('FALCON', { person: 'kim lee' });
  assert.deepEqual({ accountId: check.person.accountId, name: check.person.name, verdict: check.verdict }, { accountId: 'u-kim', name: 'Kim Lee', verdict: 'inside-pending' });
  await rejectsWith(service.requestCrossing('FALCON', { person: 'Kim Lee', reason: 'Second look at the terms.', by: 'u-eli' }), 'already-open');
  await assert.rejects(service.checkPerson('FALCON', { person: 'Nobody' }), /account id works at once/);
});

test('drift summary for Rovo names admins who could let themselves in', async () => {
  const { service } = await setup();
  const drift = await service.driftSummary('FALCON', { by: 'u-eli' });
  assert.equal(drift.status, 'intact');
  assert.deepEqual(drift.adminsWhoCouldLetThemselvesIn, ['Ada']);
  assert.equal(drift.ledgerVerified, true);
  assert.equal(drift.graphWitnesses, undefined, 'no graph without a signed-in caller');
});

test('drift summary for Rovo adds who commented on walled work without a crossing', async () => {
  const { service } = await setup();
  const asked = [];
  const request = async (query, variables, operationName) => {
    asked.push(operationName);
    if (operationName === 'wall_spaceItems') return { data: { jiraSpaceWorkItems: { edges: [{ node: { __typename: 'JiraWorkItem', id: 'ari:item/1', key: 'FALCON-1' } }] } } };
    if (operationName === 'wall_comments') {
      const author = { __typename: 'AtlassianUser', id: 'ari:cloud:identity::user/u-kim', accountId: 'u-kim' };
      return { data: { jiraWorkItemComments: { edges: [{ node: { __typename: 'JiraWorkItemComment', id: 'c1', createdAt: '2026-12-07T10:40:00Z', author } }] } } };
    }
    return { data: {} };
  };
  const drift = await service.driftSummary('FALCON', { by: 'u-eli', graph: { request, cloudId: 'cloud-1' } });
  assert.deepEqual(asked, ['wall_spaceItems', 'wall_comments'], 'only the project-level reads, not every person');
  assert.deepEqual(drift.graphWitnesses.commentedWithoutCrossing, [{ name: 'Kim', accountId: 'u-kim', items: ['FALCON-1'], comments: 1, first: '2026-12-07T10:40:00.000Z', canSeeNow: false }]);
  assert.match(drift.graphWitnesses.note, /as you/);

  const broken = await service.driftSummary('FALCON', { by: 'u-eli', graph: { request: async () => { throw new Error('graph down'); }, cloudId: 'cloud-1' } });
  assert.equal(broken.status, 'intact', 'drift still answers when the graph does not');
  assert.equal(broken.graphWitnesses.commentsRead, 0);
  assert.deepEqual(broken.graphWitnesses.errors, ['graph down']);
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
  assert.deepEqual(result.witnesses.people, [], 'no comments seen, no witnesses');
});

test('graph witnesses: a commenter without a crossing is named, an insider is covered', async () => {
  const { service } = await setup();
  const user = (id) => ({ __typename: 'AtlassianUser', id: `ari:cloud:identity::user/${id}`, accountId: id });
  const request = async (query, variables, operationName) => {
    if (operationName === 'wall_spaceItems') return { data: { jiraSpaceWorkItems: { edges: [{ node: { __typename: 'JiraWorkItem', id: 'ari:item/1', key: 'FALCON-1' } }] } } };
    if (operationName === 'wall_comments') {
      return {
        data: {
          jiraWorkItemComments: {
            edges: [
              { node: { __typename: 'JiraWorkItemComment', id: 'c1', createdAt: '2026-12-07T10:30:00Z', author: user('u-eli') } },
              { node: { __typename: 'JiraWorkItemComment', id: 'c2', createdAt: '2026-12-07T10:40:00Z', author: user('u-kim') } },
              { node: { __typename: 'JiraWorkItemComment', id: 'c3', createdAt: '2026-12-07T10:50:00Z', author: user('u-wall') } },
            ],
          },
        },
      };
    }
    return { data: {} };
  };
  const result = await service.engagementFor('10400', { request, cloudId: 'cloud-1', by: 'u-eli' });
  const w = result.witnesses;
  assert.equal(w.unrecordedPeople, 1);
  assert.deepEqual(w.people.map((p) => [p.displayName, p.status, p.canSeeNow]), [['Kim', 'unrecorded', false], ['Eli', 'recorded', true]]);
  assert.ok(!('comments' in result), 'raw comments are not sent to the page');
});

test('graph witnesses read the work items Jira lists, even when the graph lists none', async () => {
  const { service, routes } = await setup();
  routes['POST /rest/api/3/search/jql'] = { issues: [{ id: '20001', key: 'FALCON-7' }, { id: '20002', key: 'FALCON-8' }], isLast: false };
  const read = [];
  const request = async (query, variables, operationName) => {
    if (operationName === 'wall_spaceItems') return { data: { jiraSpaceWorkItems: { edges: [] } } };
    if (operationName === 'wall_comments') {
      read.push(variables.id);
      if (variables.id !== 'ari:cloud:jira:cloud-1:issue/20002') return { data: { jiraWorkItemComments: { edges: [] } } };
      const author = { __typename: 'AtlassianUser', id: 'ari:cloud:identity::user/u-kim', accountId: 'u-kim' };
      return { data: { jiraWorkItemComments: { edges: [{ node: { __typename: 'JiraWorkItemComment', id: 'c9', createdAt: '2026-12-07T10:45:00Z', author } }] } } };
    }
    return { data: {} };
  };
  const result = await service.engagementFor('10400', { request, cloudId: 'cloud-1', by: 'u-eli' });
  assert.deepEqual(read, ['ari:cloud:jira:cloud-1:issue/20001', 'ari:cloud:jira:cloud-1:issue/20002']);
  assert.deepEqual(result.witnesses.people.map((p) => [p.displayName, p.items]), [['Kim', ['FALCON-8']]]);
  assert.equal(result.witnesses.olderItemsNotRead, true);

  const drift = await service.driftSummary('FALCON', { by: 'u-eli', graph: { request, cloudId: 'cloud-1' } });
  assert.deepEqual(drift.graphWitnesses.commentedWithoutCrossing.map((p) => p.items), [['FALCON-8']]);
});

test('deleting a wall also drops its pending requests', async () => {
  const { service } = await setup();
  await service.requestCrossing('FALCON', { person: 'Kim', reason: 'Needs the model.', by: 'u-bea' });
  await service.deleteWall('10400', { confirmKey: 'FALCON', by: 'u-eli' });
  assert.deepEqual(await service.listRequests('10400'), []);
});
