import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engagement, itemComments } from '../src/server/graph.js';

function fakeGraph({ fail = {}, comments = {} } = {}) {
  const calls = [];
  const items = {
    'u-bea': { assigned: ['FALCON-1', 'OPS-9'], reported: ['FALCON-2'] },
    'u-dan': { assigned: [], reported: [] },
  };
  const request = async (query, variables, operationName) => {
    calls.push(operationName);
    if (fail[operationName]) return { errors: [{ message: fail[operationName] }] };
    const id = String(variables.userId ?? '').split('/').pop();
    const edges = (keys) => keys.map((key) => ({ node: { __typename: 'JiraWorkItem', id: key, key } }));
    if (operationName === 'wall_assigned') return { data: { atlassianUserAssignedJiraWorkItems: { edges: edges(items[id]?.assigned ?? []) } } };
    if (operationName === 'wall_reported') return { data: { atlassianUserReportedJiraWorkItems: { edges: edges(items[id]?.reported ?? []) } } };
    if (operationName === 'wall_userTeams') return { data: { atlassianUserInTeams: { edges: id === 'u-bea' ? [{ node: { displayName: 'Deal team' } }] : [] } } };
    if (operationName === 'wall_spaceItems') return { data: { jiraSpaceWorkItems: { edges: edges(['FALCON-1', 'FALCON-2']) } } };
    if (operationName === 'wall_comments') {
      assert.equal(variables.since, 'P365D');
      const nodes = (comments[variables.id] ?? []).map(([cid, author, createdAt]) => ({ __typename: 'JiraWorkItemComment', id: cid, createdAt, author }));
      return { data: { jiraWorkItemComments: { edges: nodes.map((node) => ({ node })) } } };
    }
    if (operationName === 'wall_spaceTeams') {
      assert.equal(variables.spaceAri, 'ari:cloud:jira:cloud-1:project/10400');
      return { data: { atlassianTeamsBySpace: { edges: [{ node: { displayName: 'Deal team' } }] } } };
    }
    return { errors: [{ message: 'unknown' }] };
  };
  return { request, calls };
}

const people = [
  { accountId: 'u-bea', displayName: 'Bea' },
  { accountId: 'u-dan', displayName: 'Dan' },
];

test('engagement counts only work in the walled project, with teams', async () => {
  const graph = fakeGraph();
  const result = await engagement({ request: graph.request, cloudId: 'cloud-1', projectId: '10400', projectKey: 'FALCON', people });
  assert.equal(result.evidence, 'observed');
  assert.deepEqual(result.projectTeams, ['Deal team']);
  const bea = result.people.find((p) => p.accountId === 'u-bea');
  assert.deepEqual(bea.assigned, ['FALCON-1'], 'OPS-9 is in another project');
  assert.deepEqual(bea.reported, ['FALCON-2']);
  assert.deepEqual(bea.teams, ['Deal team']);
  assert.equal(result.active, 1);
  assert.deepEqual(result.projectItems, ['FALCON-1', 'FALCON-2']);
  assert.equal(result.notVisible, 0);
  assert.deepEqual(result.errors, []);
});

test('a refused query is reported, the others still answer', async () => {
  const graph = fakeGraph({ fail: { wall_reported: 'Field atlassianUserReportedJiraWorkItems is undefined' } });
  const result = await engagement({ request: graph.request, cloudId: 'cloud-1', projectId: '10400', projectKey: 'FALCON', people });
  assert.deepEqual(result.people.find((p) => p.accountId === 'u-bea').assigned, ['FALCON-1']);
  assert.deepEqual(result.errors, ['Field atlassianUserReportedJiraWorkItems is undefined']);
});

test('at most the limit of people are queried', async () => {
  const many = Array.from({ length: 15 }, (_, i) => ({ accountId: `u-${i}` }));
  const result = await engagement({ request: fakeGraph().request, cloudId: 'cloud-1', projectId: '10400', projectKey: 'FALCON', people: many, limit: 12 });
  assert.equal(result.checked, 12);
  assert.equal(result.skipped, 3);
});

test('an account the graph refuses is marked not visible, with the full reason', async () => {
  const refusal = 'User is not permitted to query this organization; The field at path /graphStore/cypherQueryV2 was declared as a non null type';
  const graph = fakeGraph({ fail: { wall_assigned: refusal, wall_reported: refusal, wall_userTeams: refusal } });
  const result = await engagement({ request: graph.request, cloudId: 'cloud-1', projectId: '10400', projectKey: 'FALCON', people });
  assert.equal(result.notVisible, 2);
  assert.ok(result.people.every((p) => p.visible === false));
  assert.deepEqual(result.projectItems, ['FALCON-1', 'FALCON-2'], 'project-level evidence still shows');
  assert.deepEqual(result.errors, [refusal], 'the whole message, not cut short');
});

test('comments on the work items of the project are read, with the author from either field', async () => {
  const graph = fakeGraph({
    comments: {
      'FALCON-1': [['c1', { __typename: 'AtlassianUser', id: 'ari:cloud:identity::user/u-bea', accountId: 'u-bea' }, '2026-12-01T10:00:00Z']],
      'FALCON-2': [
        ['c2', { __typename: 'AtlassianUser', id: 'ari:cloud:identity::user/u-kim' }, '2026-12-02T10:00:00Z'],
        ['c3', null, '2026-12-02T11:00:00Z'],
      ],
    },
  });
  const result = await engagement({ request: graph.request, cloudId: 'cloud-1', projectId: '10400', projectKey: 'FALCON', people });
  assert.deepEqual(
    result.comments.map((c) => [c.itemKey, c.accountId]),
    [['FALCON-1', 'u-bea'], ['FALCON-2', 'u-kim']],
    'a comment without an author is left out',
  );
  assert.equal(result.commentItemsRead, 2);
  assert.equal(result.commentLookback, 'P365D');
  assert.deepEqual(result.errors, []);
});

test('comment reading stops at the item limit and reports refusals', async () => {
  const items = Array.from({ length: 6 }, (_, i) => ({ id: `ari:item/${i}`, key: `FALCON-${i}` }));
  const request = async (query, variables) => (variables.id === 'ari:item/2' ? { errors: [{ message: 'refused' }] } : { data: { jiraWorkItemComments: { edges: [] } } });
  const out = await itemComments({ request, items });
  assert.equal(out.read, 6);
  assert.deepEqual(out.errors, ['refused']);
});
