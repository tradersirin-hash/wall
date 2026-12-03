// Lab mode on a real site: create a sample walled project with a believable
// history, and remove everything it created again.
//
// The signed-in admin's own rights create the Jira objects (a project role, a
// permission scheme, a company-managed project); Wall's app account adds the role
// members and the sample work items, as it does for real crossings. The scheme
// grants Browse only to the Lab role (and to the add-ons role, so apps keep working),
// and Administer projects to Administrators: the admin can run the project but cannot
// see it, which sets up the live moment of adding themselves on the People screen.

import { LAB, PERSONAS, RecordType, appendRecord, bindLabIds, labScenario, statementHash } from '../engine/index.js';
import { acknowledgementStatement } from './statement.js';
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

  /**
   * Up to three people to play the current insiders: real accounts, not bots, and not
   * Jira admins (an insider who can also change the wall muddles the story). Falls back
   * to any real account when the site has too few.
   */
  async function insiders(users, by) {
    const humans = users.filter((u) => u.accountType === 'atlassian' && u.active !== false && u.accountId !== by && !/\bbot\b|-bot$|bot$/i.test(u.displayName ?? ''));
    const chosen = [];
    for (const user of humans.slice(0, 15)) {
      if (chosen.length === 3) break;
      try {
        const answer = await jira.post('/rest/api/3/permissions/check', { accountId: user.accountId, globalPermissions: ['ADMINISTER'] });
        if (!(answer?.globalPermissions ?? []).includes('ADMINISTER')) chosen.push(user);
      } catch {
        // An account that cannot be checked is skipped.
      }
    }
    for (const user of humans) {
      if (chosen.length === 3) break;
      if (!chosen.includes(user)) chosen.push(user);
    }
    return chosen;
  }

  async function build(lab, save, by) {
    const roles = (await adminJira.get('/rest/api/3/role')) ?? [];
    const byName = (name) => roles.find((r) => r.name === name);
    let labRole = byName(LAB.roleName);
    // A role left by an earlier Lab (it carries the Lab's description) is reused and removed with the Lab.
    lab.roleCreated = !labRole || String(labRole.description ?? '').includes(LAB.marker);
    if (!labRole) labRole = await adminJira.post('/rest/api/3/role', { name: LAB.roleName, description: `Created by ${LAB.marker}; removed by Lab teardown.` });
    lab.roleId = String(labRole.id);
    await save();

    const scheme = await adminJira.post('/rest/api/3/permissionscheme', { name: `${LAB.projectName} scheme`, description: `Created by ${LAB.marker}; removed by Lab teardown.` });
    lab.schemeId = String(scheme.id);
    await save();
    const warnings = [];
    const admins = byName('Administrators');
    const grant = async (role, permission) => {
      try {
        await adminJira.post(path`/rest/api/3/permissionscheme/${lab.schemeId}/permission`, { holder: { type: 'projectRole', parameter: String(role.id) }, permission });
      } catch (error) {
        if (permission === 'BROWSE_PROJECTS' && role === labRole) throw error;
        warnings.push(`Grant ${permission} to ${role.name} was refused (${error.detail || error.status}).`);
      }
    };
    // Apps keep access without a grant here: Jira gives its add-ons role access to every scheme.
    for (const permission of WORK_PERMISSIONS) await grant(labRole, permission);
    if (admins) await grant(admins, 'ADMINISTER_PROJECTS');

    const key = await freeKey();
    const plan = labScenario({ now: now(), adminAccountId: by, people: [] });
    const project = await adminJira.post('/rest/api/3/project', {
      key,
      name: LAB.projectName,
      projectTypeKey: 'software',
      projectTemplateKey: TEMPLATE,
      leadAccountId: by,
      assigneeType: 'UNASSIGNED',
      description: plan.project.description,
      permissionScheme: Number(lab.schemeId),
    });
    Object.assign(lab, { projectId: String(project.id), projectKey: project.key ?? key });
    await save();

    // Real people on the site play the current insiders; personas fill the history.
    const users = await adminJira.get(path`/rest/api/3/users/search?maxResults=${100}`).catch(() => []);
    const people = await insiders(users ?? [], by);
    const scenario = labScenario({ now: now(), adminAccountId: by, people });
    for (const accountId of scenario.role.members) {
      try {
        await jira.post(path`/rest/api/3/project/${lab.projectKey}/role/${lab.roleId}`, { user: [accountId] });
      } catch (error) {
        warnings.push(`Could not add ${accountId} to the Lab role (${error.detail || error.status}).`);
      }
    }
    for (const [i, summary] of SAMPLE_ITEMS.entries()) {
      const assignee = scenario.role.members[i % Math.max(scenario.role.members.length, 1)];
      const fields = { project: { id: lab.projectId }, summary, issuetype: { name: 'Task' } };
      try {
        await jira.post('/rest/api/3/issue', { fields: assignee ? { ...fields, assignee: { accountId: assignee } } : fields });
      } catch (error) {
        // An assignee the site will not accept should not cost the sample item: create it unassigned.
        try {
          if (!assignee) throw error;
          await jira.post('/rest/api/3/issue', { fields });
        } catch (second) {
          warnings.push(`Could not create the sample work item "${summary}" (${second.detail || second.status}).`);
        }
      }
    }

    const records = [];
    for (const input of bindLabIds(scenario.ledgerInputs, { projectId: lab.projectId, roleId: lab.roleId })) {
      let withKey = input.data.projectKey ? { ...input, data: { ...input.data, projectKey: lab.projectKey } } : input;
      if (input.type === RecordType.CROSSING_ACKNOWLEDGED) withKey = { ...input, data: { ...input.data, statementHash: statementHash(acknowledgementStatement(LAB.subject)) } };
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
  }

  return {
    /** The Lab, also when an earlier attempt stopped halfway (partial: no project yet). */
    async state() {
      const lab = await store.getSettings(LAB_STATE);
      if (!lab.roleId && !lab.schemeId && !lab.projectId) return null;
      return { ...lab, partial: !lab.projectId };
    },

    async create({ by }) {
      if (!by) throw new LabError('no-user', 'The Lab is created by a signed-in admin.');
      if ((await store.getSettings(LAB_STATE)).roleId) throw new LabError('lab-exists', 'The Lab, or part of an earlier attempt, already exists. Remove it first.');
      const lab = { createdAt: now(), createdBy: by };
      const save = () => store.setSettings(LAB_STATE, lab);
      try {
        return await build(lab, save, by);
      } catch (error) {
        // Undo what this attempt created, so a failed Lab leaves nothing behind.
        const undo = await this.teardown({ by }).catch(() => ({ failed: ['clean-up'] }));
        const left = undo.failed?.length ? ` Some pieces could not be removed (${undo.failed.join(', ')}); use "Remove the Lab".` : ' Nothing was left behind.';
        throw new LabError(error.code ?? 'lab-failed', `The Lab could not be created: ${error.message}.${left}`);
      }
    },

    /** Remove everything the Lab created, step by step, reporting what could not be removed. */
    async teardown({ by }) {
      if (!by) throw new LabError('no-user', 'The Lab is removed by a signed-in admin.');
      const lab = await store.getSettings(LAB_STATE);
      if (!lab.roleId && !lab.schemeId && !lab.projectId) throw new LabError('no-lab', 'There is no Lab to remove.');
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
