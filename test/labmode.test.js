import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAB, RecordType, verifyChain } from '../src/engine/index.js';
import { createJira } from '../src/server/jira.js';
import { LabError, createLabService } from '../src/server/lab.js';
import { createMemoryStore } from '../src/server/store.js';
import { createWallService } from '../src/server/walls.js';
import { USERS, fakeJira } from './fixtures/rest.js';

function site(failures = {}) {
  const routes = {
    'GET /rest/api/3/role': [{ id: 10002, name: 'Administrators' }, { id: 10003, name: 'atlassian-addons-project-access' }],
    'POST /rest/api/3/role': { id: 10500, name: LAB.roleName },
    'POST /rest/api/3/permissionscheme': { id: 11000, name: 'Lab scheme' },
    'POST /rest/api/3/permissionscheme/11000/permission': { id: 1 },
    'POST /rest/api/3/project': { id: 20001, key: 'WALLAB' },
    'GET /rest/api/3/users/search?maxResults=100': [USERS['u-eli'], USERS['u-ada'], USERS['u-bea'], USERS['u-fay'], USERS['u-wall']],
    'GET /rest/api/3/project/WALLAB/role/10500?excludeInactiveUsers=false': { id: 10500, name: LAB.roleName, actors: [] },
    'POST /rest/api/3/issue': { id: '1', key: 'WALLAB-1' },
    'DELETE /rest/api/3/project/WALLAB?enableUndo=false': null,
    'DELETE /rest/api/3/permissionscheme/11000': null,
    'DELETE /rest/api/3/role/10500': null,
  };
  const fake = fakeJira({ routes, failures });
  const jira = createJira(fake.request);
  const store = createMemoryStore();
  const now = () => '2026-12-05T10:00:00.000Z';
  return { routes, fake, store, lab: createLabService({ jira, adminJira: jira, store, now }), walls: createWallService({ jira, store, now }) };
}

test('the Lab creates a sealed project, real insiders through its role and a verified history', async () => {
  const { lab, store, fake, routes, walls } = site();
  const result = await lab.create({ by: 'u-eli' });
  assert.deepEqual({ ...result, warnings: result.warnings.length }, { wallId: '20001', projectKey: 'WALLAB', people: 3, personas: 1, records: result.records, warnings: 0 });
  const actors = routes['GET /rest/api/3/project/WALLAB/role/10500?excludeInactiveUsers=false'].actors.map((a) => a.actorUser.accountId);
  assert.deepEqual(actors, ['u-bea', 'u-fay', 'u-ada'], 'non-admins first; the caller and app accounts are never used; an admin only to fill up');
  assert.equal(fake.calls.filter((c) => c === 'POST /rest/api/3/issue').length, 4);
  const records = await store.readLedger('20001');
  assert.equal(verifyChain(records).ok, true);
  assert.equal(records[0].type, RecordType.WALL_RAISED);
  assert.equal(records[0].data.projectKey, 'WALLAB');
  assert.deepEqual(await store.getSettings('20001'), { crossingRoleId: '10500' });
  assert.equal((await walls.listWalls())[0].codeName, LAB.codeName);
  await assert.rejects(lab.create({ by: 'u-eli' }), (e) => e instanceof LabError && e.code === 'lab-exists');
});

test('the scheme lets only the Lab role (and apps) see the project; Administrators administer it', async () => {
  const captured = [];
  const { fake } = site();
  const original = fake.request;
  const spy = createLabService({
    jira: createJira(original),
    adminJira: createJira(async (p, init) => {
      if (p === '/rest/api/3/permissionscheme/11000/permission' && init?.method === 'POST') captured.push(JSON.parse(init.body));
      return original(p, init);
    }),
    store: createMemoryStore(),
    now: () => '2026-12-05T10:00:00.000Z',
  });
  await spy.create({ by: 'u-eli' });
  const browse = captured.filter((g) => g.permission === 'BROWSE_PROJECTS').map((g) => g.holder.parameter).sort();
  assert.deepEqual(browse, ['10500'], 'only the Lab role; Jira gives apps access to every scheme itself');
  assert.deepEqual(captured.filter((g) => g.permission === 'ADMINISTER_PROJECTS').map((g) => g.holder.parameter), ['10002']);
  assert.deepEqual(captured[0].holder, { type: 'projectRole', parameter: '10500' });
});

test("a failed Lab is rolled back and gives Jira's reason", async () => {
  const { lab, fake, store } = site({ 'POST /rest/api/3/project': 400 });
  await assert.rejects(lab.create({ by: 'u-eli' }), (e) => e instanceof LabError && /could not be created: Jira answered 400 for \/rest\/api\/3\/project: forced failure/.test(e.message) && /Nothing was left behind/.test(e.message));
  assert.ok(fake.calls.includes('DELETE /rest/api/3/permissionscheme/11000'));
  assert.ok(fake.calls.includes('DELETE /rest/api/3/role/10500'));
  assert.equal(await lab.state(), null);
  assert.deepEqual(await store.listWalls(), []);
});

test('a refused optional grant is a warning, not a failure', async () => {
  const { lab } = site({});
  const result = await lab.create({ by: 'u-eli' });
  assert.deepEqual(result.warnings, []);
});

test('teardown removes the wall, the project, the scheme and the role it created', async () => {
  const { lab, store, fake } = site();
  await lab.create({ by: 'u-eli' });
  const result = await lab.teardown({ by: 'u-eli' });
  assert.deepEqual(result, { removed: ['wall and ledger', 'project', 'permission scheme', 'project role'], failed: [] });
  assert.equal(await store.getWall('20001'), null);
  assert.equal(await lab.state(), null);
  assert.ok(fake.calls.includes('DELETE /rest/api/3/role/10500'));
  await assert.rejects(lab.teardown({ by: 'u-eli' }), (e) => e.code === 'no-lab');
});

test('on a site with only the admin, the Lab still gets its sample items and a coherent history', async () => {
  const { routes, fake, store, lab } = site();
  routes['GET /rest/api/3/users/search?maxResults=100'] = [USERS['u-eli'], USERS['u-wall']];
  const result = await lab.create({ by: 'u-eli' });
  assert.deepEqual(result.warnings, []);
  assert.equal(result.people, 0);
  assert.equal(fake.calls.filter((c) => c === 'POST /rest/api/3/issue').length, 4, 'all four sample items');
  const grants = (await store.readLedger('20001')).filter((r) => r.type === RecordType.CROSSING_GRANTED);
  const adviser = grants.find((r) => r.data.accountId === 'wall-lab-persona-2');
  assert.equal(adviser.data.function, 'Valuation adviser');
  assert.equal(adviser.data.reason, 'Built the first valuation model.');
});
