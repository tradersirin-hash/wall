// The wall service: raising a wall, reading a wall's state, and the scheduled check.
// Everything Jira- or storage-specific is injected (see index.js), so this runs in tests.

import {
  RecordType,
  appendRecord,
  buildCertificate,
  crossingStatus,
  describeRoute,
  driftFlagInputs,
  driftReport,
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

/**
 * The statement a person acknowledges when they are brought over a wall (after MAR
 * Article 18(2)). Its SHA-256 goes into the ledger, so the exact words are provable.
 */
export function acknowledgementStatement(subject) {
  return (
    `I acknowledge that I have been given access to inside information: ${subject}. ` +
    'I understand the legal and regulatory duties this entails, including not dealing on it and not disclosing it ' +
    'except as my work requires, and I am aware of the sanctions for insider dealing and unlawful disclosure of inside information.'
  );
}

/** A date ("2027-01-31") or a time, as the end of that day in UTC when only a date is given. */
function expiryTime(value) {
  if (value == null || value === '') return undefined;
  const text = String(value).trim();
  return isoTime(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T23:59:00Z` : text);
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

  return {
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
        return { crossingId: record.data.crossingId, role, addedToRole: added };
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
            await append(records, { type: RecordType.CROSSING_ENDED, by: app ?? 'wall', at: now(), data: { crossingId: crossing.crossingId, cause: 'expired', endedAt: crossing.expiresAt } });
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
