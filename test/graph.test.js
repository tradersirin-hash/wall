import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engagement } from '../src/server/graph.js';

function fakeGraph({ fail = {} } = {}) {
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
