// The wall service: raising a wall, reading a wall's state, and the scheduled check.
// Everything Jira- or storage-specific is injected (see index.js), so this runs in tests.

import {
  INSIDER_LIST_LAYOUT,
  RecordType,
  appendRecord,
  buildCertificate,
  commentWitnesses,
  crossingStatus,
  describeRoute,
  driftFlagInputs,
  driftReport,
  evidenceCsv,
  insiderListCsv,
  insidersAt,
  isoTime,
  ledgerState,
  raiseWallInputs,
  recordDriftInput,
  snapshotHash,
  statementHash,
  verifyChain,
  wallStateHash,
  wallTiers,
} from '../engine/index.js';
import { readAuditChanges } from './audit.js';
import { engagement, projectComments } from './graph.js';
import { acknowledgementStatement } from './statement.js';
import { PERSONA_NAMES } from './lab.js';
import { path } from './jira.js';
import { compareWithJiraBrowse, scanProjects } from './scan.js';
import { ConflictError } from './store.js';

export class WallError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WallError';
    this.code = code;
  }
}

const MINUTE = 60 * 1000;
const ADMIN_CHECKS = 'admin-checks';

export { acknowledgementStatement };

/** A date ("2027-01-31") or a time, as the end of that day in UTC when only a date is given. */
function expiryTime(value) {
  if (value == null || value === '') return undefined;
  const text = String(value).trim();
  return isoTime(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T23:59:59Z` : text);
}

/**
 * Project roles that grant Browse and that Wall may add people to: not the add-ons
 * role, and never a role that also grants Administer projects (bringing someone over
 * the wall must not make them able to change who sees it).
 */
function usableRoles(tiers) {
  return (tiers.containers?.roles ?? []).filter((r) => !r.administers && !/addons/i.test(r.roleName ?? '')).map(({ roleId, roleName }) => ({ roleId, roleName }));
}

function person(snapshot, accountId) {
  const user = snapshot.users.find((u) => u.accountId === accountId);
  return { accountId, displayName: user?.displayName ?? PERSONA_NAMES[accountId] ?? accountId, active: user?.active !== false, accountType: user?.accountType ?? 'atlassian' };
}

/** Tiers without the raw paths, for the UI and for Rovo. */
function viewTiers(tiers) {
  return {
    project: tiers.project,
    scheme: tiers.scheme,
    sealed: tiers.sealed,
    counts: tiers.counts,
    sharedScheme: tiers.sharedScheme,
    selfAdmit: tiers.selfAdmit,
    openings: tiers.openings,
    conditional: tiers.conditional,
    canSee: tiers.canSee.map(({ paths, ...rest }) => ({ ...rest, routeText: rest.routes.map(describeRoute) })),
    canChange: tiers.canChange.map((p) => ({ ...p, powers: p.powers.map(({ paths, ...rest }) => rest) })),
    roles: usableRoles(tiers),
  };
}

/**
 * @param {{ jira: ReturnType<import('./jira.js').createJira>, store: any, now: () => string,
 *           appAccountId?: () => Promise<string|null> }} deps
 */
export function createWallService({ jira, store, now, appAccountId = async () => null }) {
  async function scan(projectKey, by) {
    const extra = [by, await appAccountId()].filter(Boolean);
    const cache = await store.getSettings(ADMIN_CHECKS);
    const snapshot = await scanProjects(jira, { projectKeys: [projectKey], takenAt: now(), extraAccountIds: extra, cachedChecks: cache.checks ?? [] });
    if (snapshot.adminCheck.fromCache < snapshot.adminCheck.checked) {
      const merged = new Map((cache.checks ?? []).map((c) => [c.accountId, c]));
      for (const check of snapshot.globalChecks) merged.set(check.accountId, check);
      await store.setSettings(ADMIN_CHECKS, { checks: [...merged.values()].slice(-500) });
    }
    return { snapshot, tiers: wallTiers(snapshot, projectKey) };
  }

  async function append(records, input) {
    // One retry on a conflict: someone else appended first, so rebuild on top of their record.
    for (let attempt = 0; ; attempt += 1) {
      const record = appendRecord(records, input);
      try {
        await store.appendRecord(record);
        records.push(record);
        return record;
      } catch (error) {
        if (!(error instanceof ConflictError) || attempt > 0) throw error;
        records.splice(0, records.length, ...(await store.readLedger(record.wallId)));
      }
    }
  }

  // Everyone who could see the project when the wall was raised has a baseline crossing,
  // so only changes since then need explaining.
  async function auditFor(wall, snapshot) {
    const from = new Date(new Date(wall.raisedAt).getTime() - MINUTE).toISOString();
    try {
      const audit = await readAuditChanges(jira, { snapshot, from, to: now() });
      return { ...audit, error: null };
    } catch (error) {
      return { changes: [], snapshot, read: 0, total: null, keysMapped: 0, error: { status: error.status ?? null, message: error.message } };
    }
  }

  async function loadWall(wallId) {
    const wall = await store.getWall(wallId);
    if (!wall) throw new WallError('no-wall', `No wall ${wallId}.`);
    return wall;
  }

  async function chosenRole(wall, tiers) {
    const settings = await store.getSettings(wall.wallId);
    const roles = usableRoles(tiers);
    return { roles, role: roles.find((r) => r.roleId === settings.crossingRoleId) ?? roles[0] ?? null };
  }

  async function roleHas(projectKey, roleId, accountId) {
    const role = await jira.get(path`/rest/api/3/project/${projectKey}/role/${roleId}?excludeInactiveUsers=${'false'}`);
    return (role?.actors ?? []).some((a) => a.actorUser?.accountId === accountId);
  }

  async function addToRole(projectKey, roleId, accountId) {
    if (await roleHas(projectKey, roleId, accountId)) return false;
    await jira.post(path`/rest/api/3/project/${projectKey}/role/${roleId}`, { user: [accountId] });
    return true;
  }

  async function removeFromRole(projectKey, roleId, accountId) {
    if (!(await roleHas(projectKey, roleId, accountId))) return false;
    await jira.del(path`/rest/api/3/project/${projectKey}/role/${roleId}?user=${accountId}`);
    return true;
  }

  async function wallFor(projectKey) {
    const key = String(projectKey ?? '').trim().toUpperCase();
    const wall = (await store.listWalls()).find((w) => w.projectKey === key);
    if (!wall) throw new WallError('no-wall', `${key || 'That project'} has no wall.`);
    return wall;
  }

  async function names(accountIds) {
    const ids = [...new Set(accountIds.filter(Boolean))].filter((id) => !PERSONA_NAMES[id]);
    const out = { ...PERSONA_NAMES };
    for (let i = 0; i < ids.length; i += 100) {
      const query = ids.slice(i, i + 100).map((id) => `accountId=${encodeURIComponent(id)}`).join('&');
      try {
        const page = await jira.get(`/rest/api/3/user/bulk?maxResults=100&${query}`);
        for (const u of page?.values ?? []) out[u.accountId] = u.displayName;
      } catch {
        // Names are a convenience; account ids still identify people.
      }
    }
    return out;
  }

  /** Everyone the ledger names by account id: crossings and flagged access. */
  const ledgerAccounts = (records) => [...new Set(records.map((r) => r?.data?.accountId).filter(Boolean))];

  /**
   * A person from an account id or a name; a name must match exactly one person. Jira's user search can take a while
   * to show a new name, so a name it does not match exactly is also compared with the current names of `known`
   * accounts (people in the ledger or with access).
   */
  async function resolvePerson(text, known = []) {
    const value = String(text ?? '').trim();
    if (!value) throw new WallError('no-person', 'Name the person (a name or an Atlassian account id).');
    if (value.includes(':') || /^[0-9a-f]{24}$/i.test(value)) return { accountId: value };
    if (!/\s/.test(value)) {
      const user = await jira.get(path`/rest/api/3/user?accountId=${value}`).catch(() => null);
      if (user?.accountId) return { accountId: user.accountId, displayName: user.displayName };
    }
    const same = (name) => String(name ?? '').toLowerCase() === value.toLowerCase();
    const found = ((await jira.get(path`/rest/api/3/user/search?query=${value}&maxResults=${10}`)) ?? []).filter((u) => u.accountType === 'atlassian' && u.active !== false);
    const exact = found.filter((u) => same(u.displayName));
    if (!exact.length && known.length) {
      const current = await names(known);
      const ids = [...new Set(known)].filter((id) => same(current[id]));
      if (ids.length === 1) return { accountId: ids[0], displayName: current[ids[0]] };
    }
    const matches = exact.length ? exact : found;
    if (matches.length === 1) return { accountId: matches[0].accountId, displayName: matches[0].displayName };
    if (!matches.length) throw new WallError('no-person', `Nobody called "${value}" was found. Jira's user search can take a while to show a changed name; the account id works at once.`);
    throw new WallError('ambiguous-person', `"${value}" matches ${matches.length} people: ${matches.slice(0, 5).map((u) => u.displayName).join(', ')}. Use the full name or the account id.`);
  }

  const REQUESTS = (wallId) => `requests:${wallId}`;

  /**
   * The project's most recently updated work items as graph ids, from Jira's search as the app. The graph can be
   * slow to list a project's items even when it already holds their comments.
   */
  async function recentItems(wall, cloudId, limit = 20) {
    try {
      const page = await jira.post('/rest/api/3/search/jql', { jql: `project = ${wall.wallId} ORDER BY updated DESC`, maxResults: limit, fields: ['updated'] });
      return {
        items: (page?.issues ?? []).filter((i) => i?.id && i?.key).map((i) => ({ id: `ari:cloud:jira:${cloudId}:issue/${i.id}`, key: i.key })),
        more: page?.isLast === false,
      };
    } catch {
      return { items: [], more: false };
    }
  }

  /** Graph witnesses for a wall: comments checked against the ledger, with names and whether each person can see the project now. */
  async function witnessesFor(wall, read, canSee) {
    const records = await store.readLedger(wall.wallId);
    const app = await appAccountId();
    const witnesses = commentWitnesses({ records, comments: read.comments, ignore: [app].filter(Boolean) });
    const known = Object.fromEntries(canSee.map((p) => [p.accountId, p.displayName]));
    const missing = witnesses.people.map((p) => p.accountId).filter((id) => !known[id]);
    const looked = missing.length ? await names(missing) : {};
    const canSeeNow = new Set(canSee.map((p) => p.accountId));
    return {
      ...witnesses.summary,
      lookback: read.lookback,
      itemsRead: read.itemsRead,
      olderItemsNotRead: Boolean(read.itemsSkipped || read.more),
      people: witnesses.people.map((p) => ({ ...p, displayName: known[p.accountId] ?? looked[p.accountId] ?? p.accountId, canSeeNow: canSeeNow.has(p.accountId) })),
    };
  }

  return {
    /**
     * Engagement of the people inside the wall, observed in the Teamwork Graph as the signed-in admin,
     * and the graph witnesses: comments on the project's work items checked against the ledger.
     */
    async engagementFor(wallId, { request, cloudId, by }) {
      const wall = await loadWall(wallId);
      const { tiers } = await scan(wall.projectKey, by);
      if (!tiers.analysable) throw new WallError('not-analysable', tiers.reason);
      const people = tiers.canSee.filter((p) => p.accountType !== 'app').map((p) => ({ accountId: p.accountId, displayName: p.displayName }));
      const recent = await recentItems(wall, cloudId);
      const result = await engagement({ request, cloudId, projectId: wall.wallId, projectKey: wall.projectKey, people, commentItems: recent.items });
      const { comments, commentLookback, commentItemsRead, commentItemsSkipped, ...rest } = result;
      const read = { comments, lookback: commentLookback, itemsRead: commentItemsRead, itemsSkipped: commentItemsSkipped, more: recent.more };
      return { ...rest, callerInside: people.some((p) => p.accountId === by), witnesses: await witnessesFor(wall, read, people) };
    },

    /** The insider list (Annex I, Template 1 of Implementing Regulation (EU) 2026/1291) and the evidence file, as text. */
    async exportLists(wallId, { by }) {
      const view = await this.wallView(wallId, { by });
      const records = await store.readLedger(view.wall.wallId);
      const anchor = await store.getAnchor(view.wall.wallId);
      const names = {};
      for (const p of view.tiers.canSee ?? []) names[p.accountId] = p.displayName;
      for (const c of view.crossings) {
        names[c.accountId] = c.displayName;
        if (c.approver) names[c.approver.accountId] = c.approver.displayName;
      }
      try {
        const at = now();
        const insider = insiderListCsv({ records, at, drift: view.drift, anchor }, { bom: false });
        const evidence = evidenceCsv({ records, at, names, drift: view.drift, anchor }, { bom: false });
        return {
          layout: INSIDER_LIST_LAYOUT.source,
          officialJournal: INSIDER_LIST_LAYOUT.officialJournal,
          rows: insider.list.rows.length,
          warnings: insider.list.warnings,
          ledgerHead: insider.list.ledgerHead,
          insiderCsv: insider.csv,
          evidenceCsv: evidence.csv,
          fileStem: `${view.wall.projectKey}-insider-list-${at.slice(0, 10)}`,
        };
      } catch (error) {
        if (error.code === 'ledger-invalid') throw new WallError('ledger-invalid', error.message);
        throw error;
      }
    },

    /** Who has known about a walled project, since when and why (optionally as of a time). */
    async whoKnows(projectKey, { at } = {}) {
      const wall = await wallFor(projectKey);
      const records = await store.readLedger(wall.wallId);
      const verification = verifyChain(records, { anchor: await store.getAnchor(wall.wallId) });
      const state = ledgerState(records);
      const asOf = at ? isoTime(at) : null;
      const crossings = asOf ? insidersAt(state, asOf) : state.crossings;
      const who = await names(crossings.flatMap((c) => [c.accountId, c.approverAccountId]));
      return {
        projectKey: wall.projectKey,
        codeName: wall.codeName,
        insideInformation: wall.subject,
        wallRaised: state.wall?.identifiedAt ?? wall.raisedAt,
        asOf,
        ledgerVerified: verification.ok,
        ledgerRecords: verification.length,
        ledgerHead: verification.head,
        note: 'These are recorded crossings only. People who can see the project without a record are found by wall-drift.',
        insiders: crossings.map((c) => ({
          name: who[c.accountId] ?? c.accountId,
          accountId: c.accountId,
          since: c.obtainedAt,
          until: c.endedAt ?? c.expiresAt ?? null,
          status: crossingStatus(c, now()),
          function: c.function,
          reason: c.baseline ? 'Held access when the wall was raised' : c.reason,
          through: describeRoute(c.route),
          approvedBy: c.approverAccountId ? who[c.approverAccountId] ?? c.approverAccountId : null,
          acknowledgedAt: c.acknowledgedAt,
        })),
      };
    },

    /** May this person see the walled project, and is that recorded? For agents, before sharing or assigning. */
    async checkPerson(projectKey, { person }) {
      const wall = await wallFor(projectKey);
      const records = await store.readLedger(wall.wallId);
      const { snapshot, tiers } = await scan(wall.projectKey, null);
      const who = await resolvePerson(person, [...ledgerAccounts(records), ...(tiers.canSee ?? []).map((p) => p.accountId)]);
      const sees = tiers.canSee?.find((p) => p.accountId === who.accountId) ?? null;
      const crossing = ledgerState(records).openByAccount.get(who.accountId) ?? null;
      const name = who.displayName ?? snapshot.users.find((u) => u.accountId === who.accountId)?.displayName ?? who.accountId;
      const status = crossing ? crossingStatus(crossing, now()) : null;
      let verdict;
      if (sees && crossing && status === 'active') verdict = 'inside-recorded';
      else if (sees && crossing) verdict = 'inside-pending';
      else if (sees) verdict = 'inside-unrecorded';
      else verdict = 'outside';
      const advice = {
        'inside-recorded': `${name} is inside the wall with an acknowledged crossing${crossing?.expiresAt ? ` until ${crossing.expiresAt.slice(0, 10)}` : ''}. Sharing ${wall.projectKey} work with them is within the wall.`,
        'inside-pending': `${name} is inside the wall, but the crossing is ${status === 'expired' ? 'past its end date' : 'not acknowledged yet'}. Ask an admin before sharing more.`,
        'inside-unrecorded': `${name} can see ${wall.projectKey} without a recorded crossing. Do not share more; an admin should record or remove that access.`,
        outside: `${name} is outside the wall. Do not share ${wall.projectKey} work with them or assign it to them; request a crossing first.`,
      }[verdict];
      return {
        projectKey: wall.projectKey,
        person: { name, accountId: who.accountId },
        verdict,
        canSee: Boolean(sees),
        through: sees ? sees.routes.map(describeRoute) : [],
        crossing: crossing ? { status, since: crossing.obtainedAt, until: crossing.expiresAt, reason: crossing.reason } : null,
        advice,
      };
    },

    /** Drift, for Rovo: unrecorded access with who caused it, overstays, openings, admins who could let themselves in. */
    async driftSummary(projectKey, { by, graph } = {}) {
      const wall = await wallFor(projectKey);
      const view = await this.wallView(wall.wallId, { by });
      if (!view.drift) return { projectKey: wall.projectKey, status: 'not-analysable', reason: view.tiers.reason };
      const who = await names(view.tiers.selfAdmit);
      let graphWitnesses;
      if (graph?.request) {
        // Comments on walled work items, read from the Teamwork Graph as the person asking.
        try {
          const canSee = (view.tiers.canSee ?? []).filter((p) => p.accountType !== 'app');
          const recent = await recentItems(wall, graph.cloudId);
          const read = { ...(await projectComments({ request: graph.request, cloudId: graph.cloudId, projectId: wall.wallId, projectKey: wall.projectKey, items: recent.items })), more: recent.more };
          const w = await witnessesFor(wall, read, canSee);
          graphWitnesses = {
            commentsRead: w.comments,
            itemsRead: w.itemsRead,
            commentedWithoutCrossing: w.people
              .filter((p) => p.status === 'unrecorded')
              .map((p) => ({ name: p.displayName, accountId: p.accountId, items: p.items, comments: p.unrecorded, first: p.firstUnrecordedAt, canSeeNow: p.canSeeNow })),
            note: canSee.some((p) => p.accountId === by)
              ? 'Read from the Teamwork Graph as you: comments updated in the last year on the most recently updated work items.'
              : 'You cannot see this project, and the Teamwork Graph only shows what you may see, so it showed no comments.',
            ...(read.errors.length ? { errors: read.errors } : {}),
          };
        } catch (error) {
          graphWitnesses = { error: error.message ?? 'The Teamwork Graph could not be read.' };
        }
      }
      return {
        projectKey: wall.projectKey,
        status: view.drift.status,
        checkedAt: view.drift.at,
        summary: view.drift.summary,
        unrecorded: view.drift.unrecorded.map((u) => ({ name: u.displayName, accountId: u.accountId, how: u.attribution.sentence })),
        overstays: view.drift.overstay.map((o) => ({ name: o.displayName, expired: o.expiresAt })),
        openings: view.tiers.openings.map((o) => o.label),
        adminsWhoCouldLetThemselvesIn: view.tiers.selfAdmit.map((id) => who[id] ?? id),
        ledgerVerified: view.verification.ok,
        ...(graphWitnesses ? { graphWitnesses } : {}),
      };
    },

    /** File a request to bring a person over the wall. It never grants access; an admin decides on Wall's page. */
    async requestCrossing(projectKey, { person, reason, fn, until, by }) {
      if (!by) throw new WallError('no-user', 'A request is filed by a signed-in person.');
      const wall = await wallFor(projectKey);
      const records = await store.readLedger(wall.wallId);
      const who = await resolvePerson(person, ledgerAccounts(records));
      const text = String(reason ?? '').trim();
      if (text.length < 3) throw new WallError('no-reason', 'Give a reason of at least three characters.');
      const expiresAt = expiryTime(until);
      if (ledgerState(records).openByAccount.has(who.accountId)) {
        throw new WallError('already-open', 'This person already has an open crossing.');
      }
      const all = (await store.getSettings(REQUESTS(wall.wallId))).items ?? [];
      const request = { requestId: `R${Date.parse(now()).toString(36)}${all.length}`, accountId: who.accountId, reason: text, function: String(fn ?? '').trim() || null, expiresAt: expiresAt ?? null, requestedBy: by, requestedAt: now() };
      await store.setSettings(REQUESTS(wall.wallId), { items: [...all, request] });
      return { ...request, projectKey: wall.projectKey, status: 'pending', next: 'A Jira admin approves or declines it on the wall\'s page in Wall.' };
    },

    async listRequests(wallId) {
      const items = (await store.getSettings(REQUESTS(wallId))).items ?? [];
      const who = await names(items.flatMap((r) => [r.accountId, r.requestedBy]));
      return items.map((r) => ({ ...r, name: who[r.accountId] ?? r.accountId, requestedByName: who[r.requestedBy] ?? r.requestedBy }));
    },

    async decideRequest(wallId, { requestId, approve, by }) {
      const items = (await store.getSettings(REQUESTS(wallId))).items ?? [];
      const request = items.find((r) => r.requestId === requestId);
      if (!request) throw new WallError('no-request', 'That request is no longer pending.');
      let result = { requestId, approved: false };
      if (approve) {
        const granted = await this.grantCrossing(wallId, { accountId: request.accountId, reason: request.reason, fn: request.function, expiresAt: request.expiresAt, by, requestedBy: request.requestedBy });
        result = { requestId, approved: true, crossingId: granted.crossingId, role: granted.role, accountId: request.accountId };
      }
      await store.setSettings(REQUESTS(wallId), { items: items.filter((r) => r.requestId !== requestId) });
      return result;
    },

    /** Company-managed projects, with the ones already walled marked. */
    async candidateProjects() {
      const walled = new Set((await store.listWalls()).map((w) => w.projectKey));
      const { items, complete } = await jira.paged((startAt) => path`/rest/api/3/project/search?startAt=${startAt}&maxResults=${50}&orderBy=${'name'}`, { limit: 500 });
      return {
        complete,
        projects: items.map((p) => ({
          id: String(p.id),
          key: p.key,
          name: p.name,
          teamManaged: p.simplified === true || p.style === 'next-gen',
          walled: walled.has(p.key),
        })),
      };
    },

    async listWalls() {
      const walls = await store.listWalls();
      const out = [];
      for (const wall of walls) out.push({ ...wall, lastScan: await store.latestScan(wall.wallId) });
      return out;
    },

    /** Raise a wall: scan the project, and record everyone who can already see it as a baseline crossing. */
    async raiseWall({ projectKey, subject, codeName, identifiedAt, by }) {
      if (!by) throw new WallError('no-user', 'A wall is raised by a signed-in person.');
      const key = String(projectKey ?? '').trim().toUpperCase();
      if (!key) throw new WallError('no-project', 'Choose a project.');
      if ((await store.listWalls()).some((w) => w.projectKey === key)) throw new WallError('already-walled', `${key} already has a wall.`);
      const { snapshot, tiers } = await scan(key, by);
      if (!tiers.found) throw new WallError('no-project', tiers.reason);
      if (!tiers.analysable) throw new WallError('not-analysable', tiers.reason);
      const at = now();
      const records = [];
      for (const input of raiseWallInputs(tiers, { by, at, subject, codeName, identifiedAt: identifiedAt || undefined })) {
        await append(records, input);
      }
      await store.insertWall({ wallId: tiers.project.id, projectKey: tiers.project.key, subject: records[0].data.subject, codeName: records[0].data.codeName ?? null, status: 'raised', raisedAt: at, updatedAt: at });
      await store.saveScan({ wallId: tiers.project.id, takenAt: snapshot.takenAt, scanHash: snapshotHash(snapshot), wallHash: wallStateHash(tiers), summary: { counts: tiers.counts, drift: null } });
      return { wallId: tiers.project.id, projectKey: tiers.project.key, records: records.length, baseline: records.length - 1 };
    },

    /** Everything the wall page shows: tiers, ledger, verification, drift with attribution. */
    async wallView(wallId, { by } = {}) {
      const wall = await store.getWall(wallId);
      if (!wall) throw new WallError('no-wall', `No wall ${wallId}.`);
      const records = await store.readLedger(wall.wallId);
      const anchor = await store.getAnchor(wall.wallId);
      const verification = verifyChain(records, { anchor });
      const { snapshot, tiers } = await scan(wall.projectKey, by);
      const app = await appAccountId();
      const audit = await auditFor(wall, snapshot);
      const at = now();
      const drift = tiers.analysable
        ? driftReport({ tiers, records, at, changes: audit.changes, snapshot: audit.snapshot, ignoreAccountIds: app ? [app] : [] })
        : null;
      const state = ledgerState(records);
      if (tiers.analysable) {
        await store.saveScan({ wallId: wall.wallId, takenAt: snapshot.takenAt, scanHash: snapshotHash(snapshot), wallHash: wallStateHash(tiers), summary: { counts: tiers.counts, drift: drift.summary } }).catch(() => {});
      }
      const certificate = tiers.analysable
        ? buildCertificate({ snapshot, tiers, ledgerHead: verification.head, drift, issuedAt: at, issuedBy: by ?? null })
        : null;
      return {
        wall,
        at,
        tiers: tiers.analysable ? viewTiers(tiers) : { analysable: false, reason: tiers.reason },
        jiraCheck: tiers.analysable ? compareWithJiraBrowse(tiers, snapshot) : null,
        verification: { ok: verification.ok, length: verification.length, head: verification.head, anchored: verification.anchored, problems: verification.problems },
        crossings: state.crossings.map((c) => ({
          crossingId: c.crossingId,
          ...person(snapshot, c.accountId),
          route: c.route,
          routeText: describeRoute(c.route),
          reason: c.reason,
          function: c.function,
          approver: c.approverAccountId ? person(snapshot, c.approverAccountId) : null,
          obtainedAt: c.obtainedAt,
          expiresAt: c.expiresAt,
          acknowledgedAt: c.acknowledgedAt,
          endedAt: c.endedAt,
          baseline: c.baseline,
          status: crossingStatus(c, at),
        })),
        records: records.map((r) => ({ seq: r.seq, type: r.type, at: r.at, by: r.by, hash: r.hash })),
        drift,
        audit: { read: audit.read, keysMapped: audit.keysMapped, error: audit.error },
        problems: snapshot.problems,
        adminCheck: snapshot.adminCheck,
        certificate,
        appAccountId: app,
        crossingRole: tiers.analysable ? (await chosenRole(wall, tiers)).role : null,
        statement: acknowledgementStatement(wall.subject),
      };
    },

    /** Choose the project role Wall adds people to when it grants a crossing. */
    async setCrossingRole(wallId, { roleId, by }) {
      if (!by) throw new WallError('no-user', 'Settings are changed by a signed-in person.');
      const wall = await loadWall(wallId);
      const { tiers } = await scan(wall.projectKey, by);
      const role = usableRoles(tiers).find((r) => r.roleId === String(roleId));
      if (!role) throw new WallError('bad-role', 'Choose a project role that grants Browse projects in this project.');
      await store.setSettings(wall.wallId, { ...(await store.getSettings(wall.wallId)), crossingRoleId: role.roleId });
      return role;
    },

    /**
     * Bring a person over the wall: Wall adds them to the crossing role as the app and
     * records the crossing, approved by the signed-in admin. Nobody approves their own.
     */
    async grantCrossing(wallId, { accountId, reason, fn, expiresAt, by, requestedBy }) {
      if (!by) throw new WallError('no-user', 'A crossing is approved by a signed-in person.');
      if (!accountId) throw new WallError('no-person', 'Choose the person to bring over the wall.');
      if (accountId === by) throw new WallError('self-approval', 'You cannot approve your own crossing. Ask another admin to approve it.');
      const wall = await loadWall(wallId);
      if (wall.status !== 'raised') throw new WallError('wall-lowered', 'This wall is no longer raised.');
      const records = await store.readLedger(wall.wallId);
      if (ledgerState(records).openByAccount.has(accountId)) throw new WallError('already-open', 'This person already has an open crossing.');
      const { tiers } = await scan(wall.projectKey, by);
      const { role } = await chosenRole(wall, tiers);
      if (!role) {
        throw new WallError('no-role', "No project role grants Browse projects in this project's permission scheme, so Wall has no role to add people to. Grant Browse projects to a project role first.");
      }
      const input = {
        type: RecordType.CROSSING_GRANTED,
        by,
        at: now(),
        data: {
          accountId,
          route: { kind: 'role', roleId: role.roleId, roleName: role.roleName },
          reason,
          function: fn || undefined,
          approverAccountId: by,
          requestedBy: requestedBy || by,
          expiresAt: expiryTime(expiresAt),
        },
      };
      appendRecord(records, input); // validate before touching Jira
      const added = await addToRole(wall.projectKey, role.roleId, accountId);
      try {
        const record = await append(records, input);
        // The person's current name: the user picker can show an older one while Jira's user search catches up.
        const name = (await names([accountId]))[accountId] ?? null;
        return { crossingId: record.data.crossingId, role, addedToRole: added, name };
      } catch (error) {
        if (added) await removeFromRole(wall.projectKey, role.roleId, accountId).catch(() => {});
        throw error;
      }
    },

    /** End a crossing: remove the person from Wall's role (when that was the route) and record the end. */
    async endCrossing(wallId, { crossingId, by, cause = 'removed', note }) {
      if (!by) throw new WallError('no-user', 'A crossing is ended by a signed-in person.');
      const wall = await loadWall(wallId);
      const records = await store.readLedger(wall.wallId);
      const crossing = ledgerState(records).byId.get(crossingId);
      if (!crossing || crossing.endedAt) throw new WallError('not-open', 'This crossing is not open.');
      appendRecord(records, { type: RecordType.CROSSING_ENDED, by, at: now(), data: { crossingId, cause, note } });
      let removed = false;
      if (crossing.route.kind === 'role' && crossing.route.roleId) {
        removed = await removeFromRole(wall.projectKey, crossing.route.roleId, crossing.accountId);
      }
      await append(records, { type: RecordType.CROSSING_ENDED, by, at: now(), data: { crossingId, cause, note } });
      return { crossingId, removedFromRole: removed, route: crossing.route };
    },

    /** Record an unrecorded crossing after the fact, from the drift list. */
    async recordCrossing(wallId, { accountId, reason, fn, expiresAt, by }) {
      if (!by) throw new WallError('no-user', 'A crossing is recorded by a signed-in person.');
      if (accountId === by) throw new WallError('self-approval', 'You cannot record your own crossing. Ask another admin to record it.');
      const wall = await loadWall(wallId);
      const records = await store.readLedger(wall.wallId);
      const { snapshot, tiers } = await scan(wall.projectKey, by);
      const audit = await auditFor(wall, snapshot);
      const app = await appAccountId();
      const drift = driftReport({ tiers, records, at: now(), changes: audit.changes, snapshot: audit.snapshot, ignoreAccountIds: app ? [app] : [] });
      const entry = drift.unrecorded.find((u) => u.accountId === accountId);
      if (!entry) throw new WallError('not-unrecorded', 'This person has no unrecorded access to record.');
      const input = recordDriftInput(entry, { by, at: now(), reason, approverAccountId: by, expiresAt: expiryTime(expiresAt), fn: fn || undefined });
      const record = await append(records, input);
      return { crossingId: record.data.crossingId, obtainedAt: record.data.obtainedAt, attributed: Boolean(entry.attribution?.found) };
    },

    /** What the acknowledgement panel shows to the signed-in person, about themselves only. */
    async panelState({ projectId, by }) {
      const wall = await store.getWall(projectId);
      if (!wall || wall.status !== 'raised') return { walled: false };
      const state = ledgerState(await store.readLedger(wall.wallId));
      const crossing = state.openByAccount.get(by) ?? null;
      return {
        walled: true,
        projectKey: wall.projectKey,
        codeName: wall.codeName,
        subject: wall.subject,
        statement: acknowledgementStatement(wall.subject),
        crossing: crossing
          ? {
              crossingId: crossing.crossingId,
              status: crossingStatus(crossing, now()),
              reason: crossing.reason,
              obtainedAt: crossing.obtainedAt,
              expiresAt: crossing.expiresAt,
              acknowledgedAt: crossing.acknowledgedAt,
            }
          : null,
      };
    },

    /** The signed-in person acknowledges their duties for their own open crossing. */
    async acknowledge({ projectId, by }) {
      if (!by) throw new WallError('no-user', 'Only a signed-in person can acknowledge.');
      const wall = await store.getWall(projectId);
      if (!wall) throw new WallError('no-wall', 'This project has no wall.');
      const records = await store.readLedger(wall.wallId);
      const crossing = ledgerState(records).openByAccount.get(by);
      if (!crossing) throw new WallError('no-crossing', 'You have no recorded crossing for this project.');
      if (crossing.acknowledgedAt) return { crossingId: crossing.crossingId, acknowledgedAt: crossing.acknowledgedAt };
      const record = await append(records, {
        type: RecordType.CROSSING_ACKNOWLEDGED,
        by,
        at: now(),
        data: { crossingId: crossing.crossingId, statementHash: statementHash(acknowledgementStatement(wall.subject)) },
      });
      return { crossingId: crossing.crossingId, acknowledgedAt: record.data.acknowledgedAt };
    },

    /**
     * Delete a wall and its whole ledger. Irreversible; the caller must type the
     * project key. Jira itself is not changed: nobody loses access.
     */
    async deleteWall(wallId, { confirmKey, by }) {
      if (!by) throw new WallError('no-user', 'A wall is deleted by a signed-in person.');
      const wall = await store.getWall(wallId);
      if (!wall) throw new WallError('no-wall', `No wall ${wallId}.`);
      if (String(confirmKey ?? '').trim().toUpperCase() !== wall.projectKey) {
        throw new WallError('not-confirmed', `Type ${wall.projectKey} to delete this wall.`);
      }
      const records = (await store.readLedger(wall.wallId)).length;
      await store.deleteWall(wall.wallId);
      await store.setSettings(REQUESTS(wall.wallId), {});
      return { wallId: wall.wallId, projectKey: wall.projectKey, recordsDeleted: records };
    },

    /** The scheduled check: for every raised wall, flag new unrecorded crossings in its ledger. */
    async checkWalls() {
      const results = [];
      const app = await appAccountId();
      for (const wall of await store.listWalls()) {
        if (wall.status !== 'raised') continue;
        try {
          const records = await store.readLedger(wall.wallId);
          // Crossings granted through a role end themselves when they expire.
          let expired = 0;
          for (const crossing of ledgerState(records).crossings) {
            if (crossing.endedAt || crossingStatus(crossing, now()) !== 'expired' || crossing.route.kind !== 'role' || !crossing.route.roleId) continue;
            await removeFromRole(wall.projectKey, crossing.route.roleId, crossing.accountId);
            await append(records, { type: RecordType.CROSSING_ENDED, by: app ?? 'wall', at: now(), data: { crossingId: crossing.crossingId, cause: 'expired', note: `Planned end ${crossing.expiresAt}; access removed by Wall's hourly check.` } });
            expired += 1;
          }
          const { snapshot, tiers } = await scan(wall.projectKey, null);
          if (!tiers.analysable) {
            results.push({ wallId: wall.wallId, skipped: tiers.reason });
            continue;
          }
          const audit = await auditFor(wall, snapshot);
          const at = now();
          const drift = driftReport({ tiers, records, at, changes: audit.changes, snapshot: audit.snapshot, ignoreAccountIds: app ? [app] : [] });
          const flags = driftFlagInputs(drift, records, { by: app ?? 'wall' });
          for (const input of flags) await append(records, input);
          await store.saveScan({ wallId: wall.wallId, takenAt: snapshot.takenAt, scanHash: snapshotHash(snapshot), wallHash: wallStateHash(tiers), summary: { counts: tiers.counts, drift: drift.summary } });
          await store.updateWall(wall.wallId, { status: wall.status, updatedAt: at });
          results.push({ wallId: wall.wallId, status: drift.status, flagged: flags.length, expired });
        } catch (error) {
          results.push({ wallId: wall.wallId, error: error.message });
        }
      }
      return results;
    },
  };
}
