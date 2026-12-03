// Lab mode on a real site: create a sample walled project with a believable
// history, and remove everything it created again.
//
// The signed-in admin's own rights create the Jira objects (a project role, a
// permission scheme, a company-managed project); Wall's app account adds the role
// members and the sample work items, as it does for real crossings. The scheme
// grants Browse only to the Lab role (and to the add-ons role, so apps keep working),
// and Administer projects to Administrators: the admin can run the project but cannot
// see it, which sets up the live moment of adding themselves on the People screen.

import { LAB, PERSONAS, appendRecord, bindLabIds, labScenario } from '../engine/index.js';
import { path } from './jira.js';

export const LAB_STATE = 'lab';
const KEYS = ['WALLAB', 'WALLAB2', 'WALLAB3', 'WALLAB4', 'WALLAB5'];
const TEMPLATE = 'com.pyxis.greenhopper.jira:gh-simplified-kanban-classic';
const WORK_PERMISSIONS = [
  'BROWSE_PROJECTS',
  'CREATE_ISSUES',
  'EDIT_ISSUES',
  'ASSIGN_ISSUES',
  'ASSIGNABLE_USER',
  'TRANSITION_ISSUES',
  'RESOLVE_ISSUES',
  'CLOSE_ISSUES',
  'ADD_COMMENTS',
  'SCHEDULE_ISSUES',
  'LINK_ISSUES',
];
const SAMPLE_ITEMS = [
  'Draft the share purchase agreement',
  'Valuation model, third round',
  'Board pack for the January meeting',
  'Regulatory announcement draft (hold until signing)',
];

export class LabError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LabError';
    this.code = code;
  }
}

/** Display names for the Lab's personas, which have no Atlassian account. */
export const PERSONA_NAMES = Object.fromEntries(PERSONAS.map((p) => [p.accountId, p.displayName]));

/**
 * @param {{ jira: any, adminJira: any, store: any, now: () => string }} deps
 *   jira acts as the app; adminJira acts as the signed-in admin.
 */
export function createLabService({ jira, adminJira, store, now }) {
  async function freeKey() {
    for (const key of KEYS) {
      try {
        await adminJira.get(path`/rest/api/3/project/${key}`);
      } catch (error) {
        if (error.status === 404) return key;
        throw error;
      }
    }
    throw new LabError('no-key', 'The project keys WALLAB to WALLAB5 are all taken.');
  }

  return {
    async state() {
      const lab = await store.getSettings(LAB_STATE);
      return lab.projectId ? lab : null;
    },

    async create({ by }) {
      if (!by) throw new LabError('no-user', 'The Lab is created by a signed-in admin.');
      if ((await store.getSettings(LAB_STATE)).projectId) throw new LabError('lab-exists', 'The Lab already exists. Remove it first.');

      const roles = (await adminJira.get('/rest/api/3/role')) ?? [];
      const byName = (name) => roles.find((r) => r.name === name);
      let labRole = byName(LAB.roleName);
      const roleCreated = !labRole;
      if (!labRole) labRole = await adminJira.post('/rest/api/3/role', { name: LAB.roleName, description: `Created by ${LAB.marker}; removed by Lab teardown.` });
      const admins = byName('Administrators');
      const addons = byName('atlassian-addons-project-access');
      const holder = (role) => ({ type: 'projectRole', parameter: String(role.id), value: String(role.id) });
      const permissions = [];
      for (const permission of WORK_PERMISSIONS) {
        permissions.push({ holder: holder(labRole), permission });
        if (addons) permissions.push({ holder: holder(addons), permission });
      }
      if (admins) permissions.push({ holder: holder(admins), permission: 'ADMINISTER_PROJECTS' });

      const lab = { roleId: String(labRole.id), roleCreated, createdAt: now(), createdBy: by };
      const scheme = await adminJira.post('/rest/api/3/permissionscheme', {
        name: `${LAB.projectName} scheme`,
        description: `Created by ${LAB.marker}; removed by Lab teardown.`,
        permissions,
      });
      lab.schemeId = String(scheme.id);
      await store.setSettings(LAB_STATE, lab);

      const key = await freeKey();
      const plan = labScenario({ now: now(), adminAccountId: by, people: [] });
      const project = await adminJira.post('/rest/api/3/project', {
        key,
        name: LAB.projectName,
        projectTypeKey: 'software',
        projectTemplateKey: TEMPLATE,
        leadAccountId: by,
        description: plan.project.description,
        permissionScheme: Number(scheme.id),
      });
      Object.assign(lab, { projectId: String(project.id), projectKey: project.key ?? key });
      await store.setSettings(LAB_STATE, lab);

      // Real people on the site play the current insiders; personas fill the history.
      const users = await adminJira.get(path`/rest/api/3/users/search?maxResults=${100}`).catch(() => []);
      const people = (users ?? []).filter((u) => u.accountType === 'atlassian' && u.active !== false && u.accountId !== by);
      const scenario = labScenario({ now: now(), adminAccountId: by, people });
      const warnings = [];
      for (const accountId of scenario.role.members) {
        try {
          await jira.post(path`/rest/api/3/project/${lab.projectKey}/role/${lab.roleId}`, { user: [accountId] });
        } catch (error) {
          warnings.push(`Could not add ${accountId} to the Lab role (${error.status ?? 'error'}).`);
        }
      }
      for (const [i, summary] of SAMPLE_ITEMS.entries()) {
        const assignee = scenario.role.members[i % Math.max(scenario.role.members.length, 1)];
        try {
          await jira.post('/rest/api/3/issue', {
            fields: { project: { id: lab.projectId }, summary, issuetype: { name: 'Task' }, ...(assignee ? { assignee: { accountId: assignee } } : {}) },
          });
        } catch (error) {
          warnings.push(`Could not create the sample work item "${summary}" (${error.status ?? 'error'}).`);
        }
      }

      const records = [];
      for (const input of bindLabIds(scenario.ledgerInputs, { projectId: lab.projectId, roleId: lab.roleId })) {
        const withKey = input.data.projectKey ? { ...input, data: { ...input.data, projectKey: lab.projectKey } } : input;
        const record = appendRecord(records, withKey);
        await store.appendRecord(record);
        records.push(record);
      }
      await store.insertWall({
        wallId: lab.projectId,
        projectKey: lab.projectKey,
        subject: LAB.subject,
        codeName: LAB.codeName,
        status: 'raised',
        raisedAt: records[0].at,
        updatedAt: now(),
      });
      await store.setSettings(lab.projectId, { crossingRoleId: lab.roleId });
      return { wallId: lab.projectId, projectKey: lab.projectKey, people: scenario.role.members.length, personas: scenario.personas.length, records: records.length, warnings };
    },

    /** Remove everything the Lab created, step by step, reporting what could not be removed. */
    async teardown({ by }) {
      if (!by) throw new LabError('no-user', 'The Lab is removed by a signed-in admin.');
      const lab = await store.getSettings(LAB_STATE);
      if (!lab.schemeId && !lab.projectId) throw new LabError('no-lab', 'There is no Lab to remove.');
      const removed = [];
      const failed = [];
      const step = async (what, fn) => {
        try {
          await fn();
          removed.push(what);
        } catch (error) {
          if (error.status === 404) removed.push(what);
          else failed.push(`${what} (${error.status ?? error.message})`);
        }
      };
      if (lab.projectId) await step('wall and ledger', () => store.deleteWall(lab.projectId));
      if (lab.projectKey) await step('project', () => adminJira.del(path`/rest/api/3/project/${lab.projectKey}?enableUndo=${'false'}`));
      if (lab.schemeId) await step('permission scheme', () => adminJira.del(path`/rest/api/3/permissionscheme/${lab.schemeId}`));
      if (lab.roleCreated && lab.roleId) await step('project role', () => adminJira.del(path`/rest/api/3/role/${lab.roleId}`));
      await store.setSettings(LAB_STATE, failed.length ? lab : {});
      return { removed, failed };
    },
  };
}
