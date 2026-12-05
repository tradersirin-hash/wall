// Wall admin page (UI Kit): the walls, raising a wall, and one wall's state.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  CodeBlock,
  DatePicker,
  DynamicTable,
  EmptyState,
  ErrorMessage,
  Form,
  FormFooter,
  FormSection,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Textfield,
  UserPicker,
  useForm,
} from '@forge/react';
import { invoke } from '@forge/bridge';

async function call(name, payload = {}) {
  const result = await invoke(name, payload);
  if (result?.error) {
    const error = new Error(result.error.message);
    error.code = result.error.code;
    throw error;
  }
  return result?.data;
}

/** "1 person", "3 people", "1 account", "0 accounts". */
const n = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

const fmt = (iso) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '');
const short = (hash) => (hash ? `${hash.slice(0, 12)}…` : '');

const EVIDENCE = {
  'confirmed-by-jira': ['success', 'Confirmed by Jira'],
  'proven-static': ['default', 'From the scheme'],
  conditional: ['moved', 'Depends on the item'],
  unknown: ['removed', 'Not visible to apps'],
};

const STATUS = {
  active: ['success', 'Recorded'],
  'awaiting-acknowledgement': ['inprogress', 'Awaiting acknowledgement'],
  expired: ['removed', 'Expired, still inside'],
  ended: ['default', 'Ended'],
  scheduled: ['new', 'Scheduled'],
};

const POWER = {
  'edit-permission-scheme': 'Edits the permission scheme and any project role',
  'edit-role-members': 'Adds people to the roles that grant Browse',
  'edit-group-members': 'Adds people to the groups that grant Browse',
  'grant-self-admin': 'Can make themselves a Jira admin',
};

function Evidence({ level }) {
  const [appearance, text] = EVIDENCE[level] ?? ['default', level];
  return <Lozenge appearance={appearance}>{text}</Lozenge>;
}

function Person({ p }) {
  return (
    <Inline space="space.050" alignBlock="center" shouldWrap>
      <Text>{p.displayName ?? p.label}</Text>
      {p.active === false ? <Lozenge>Inactive</Lozenge> : null}
      {p.accountType === 'app' ? <Lozenge appearance="new">App</Lozenge> : null}
    </Inline>
  );
}

function table(head, rows) {
  return {
    head: { cells: head.map((content, i) => ({ key: `h${i}`, content })) },
    rows: rows.map((cells, r) => ({ key: `r${r}`, cells: cells.map((content, c) => ({ key: `c${r}-${c}`, content })) })),
  };
}

// ---------------------------------------------------------------------------

function WallList({ walls, onOpen }) {
  if (!walls.length) {
    return <EmptyState header="No walls yet" description="Raise a wall over a confidential project to see who can see it, who can change that, and every crossing." />;
  }
  const { head, rows } = table(
    ['Project', 'Inside information', 'People who can see', 'Last check', ''],
    walls.map((w) => [
      <Strong>{w.projectKey}</Strong>,
      <Text>{w.subject}</Text>,
      <Text>{w.lastScan?.summary?.counts?.canSee == null ? '-' : w.lastScan.summary.counts.canSee - (w.lastScan.summary.counts.canSeeApps ?? 0)}</Text>,
      <Inline space="space.050">
        <Text>{fmt(w.lastScan?.takenAt)}</Text>
        {w.lastScan?.summary?.drift ? (
          <Lozenge appearance={w.lastScan.summary.drift.status === 'intact' ? 'success' : 'removed'}>{w.lastScan.summary.drift.status}</Lozenge>
        ) : null}
      </Inline>,
      <Button onClick={() => onOpen(w.wallId)}>Open</Button>,
    ]),
  );
  return <DynamicTable head={head} rows={rows} />;
}

function RaiseWall({ onRaised }) {
  const [candidates, setCandidates] = useState(null);
  const [project, setProject] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Text fields are uncontrolled (useForm): keystrokes are not sent back and forth on every change.
  const { handleSubmit, register, getFieldId, formState } = useForm();

  const load = () => {
    setError(null);
    setCandidates(null);
    call('candidateProjects')
      .then((r) => setCandidates(r.projects))
      .catch((e) => setError(e.message));
  };
  useEffect(load, []);

  const submit = async (values) => {
    setBusy(true);
    setError(null);
    try {
      const result = await call('raiseWall', { projectKey: project?.value, subject: values.subject, codeName: values.codeName });
      onRaised(result.wallId);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (!candidates) {
    return error ? (
      <SectionMessage appearance="error" title="Projects could not be read">
        <Text>{error}</Text>
      </SectionMessage>
    ) : (
      <Spinner label="Loading projects" />
    );
  }
  const open = candidates.filter((p) => !p.teamManaged && !p.walled);
  const teamManaged = candidates.filter((p) => p.teamManaged).length;
  if (!open.length) {
    const allWalled = candidates.some((p) => !p.teamManaged);
    return (
      <SectionMessage appearance="information" title={allWalled ? 'Every company-managed project already has a wall' : 'No company-managed project yet'}>
        <Stack space="space.100">
          {allWalled ? (
            <Text>Open a wall from the list above, or create another company-managed project.</Text>
          ) : (
            <Text>
              Wall works on company-managed projects, whose access is set by a permission scheme.
              {teamManaged ? ` This site has ${n(teamManaged, 'team-managed project')}, which Wall cannot wall.` : ''}
            </Text>
          )}
          <Text>To create one: Projects &gt; Create project &gt; pick a template (for example Kanban) &gt; on the project type step choose "Company-managed".</Text>
          <Inline>
            <Button onClick={load}>Check again</Button>
          </Inline>
        </Stack>
      </SectionMessage>
    );
  }
  return (
    <Form onSubmit={handleSubmit(submit)}>
      <FormSection>
        <Stack space="space.150">
          <Text>
            Wall records everyone who can see the project now as a baseline crossing; each of them still has to acknowledge.
            {teamManaged ? ` ${n(teamManaged, 'team-managed project')} ${teamManaged === 1 ? 'is' : 'are'} not listed: their access is not set by a permission scheme.` : ''}
          </Text>
          <Stack space="space.050">
            <Label labelFor="wall-project">Project</Label>
            <Select inputId="wall-project" options={open.map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }))} value={project} onChange={(v) => setProject(v)} placeholder="Choose a company-managed project" />
          </Stack>
          <Stack space="space.050">
            <Label labelFor={getFieldId('subject')}>Inside information this project holds</Label>
            <Textfield {...register('subject', { required: true, minLength: 3 })} placeholder="For example: proposed acquisition of a listed competitor" />
            {formState.errors.subject ? <ErrorMessage>Describe it in at least three characters.</ErrorMessage> : null}
          </Stack>
          <Stack space="space.050">
            <Label labelFor={getFieldId('codeName')}>Code name (optional)</Label>
            <Textfield {...register('codeName')} placeholder="Falcon" />
          </Stack>
          {error ? (
            <SectionMessage appearance="error" title="The wall was not raised">
              <Text>{error}</Text>
            </SectionMessage>
          ) : null}
        </Stack>
      </FormSection>
      <FormFooter align="start">
        <Button appearance="primary" type="submit" isDisabled={busy || !project}>
          {busy ? 'Raising…' : 'Raise the wall'}
        </Button>
      </FormFooter>
    </Form>
  );
}

// ---------------------------------------------------------------------------

function BringOverForm({ view, onGranted }) {
  const [person, setPerson] = useState(null);
  const [expiry, setExpiry] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const { handleSubmit, register, getFieldId, formState } = useForm();

  const submit = async (values) => {
    if (!person) {
      setError('Choose the person to bring over the wall.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await call('grantCrossing', { wallId: view.wall.wallId, accountId: person.id, reason: values.reason, fn: values.fn, expiresAt: expiry || undefined });
      onGranted(`${result.name ?? person.name} was added to role "${result.role.roleName}" and the crossing is recorded. They acknowledge in the Wall panel on any ${view.wall.projectKey} work item.`);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <Form onSubmit={handleSubmit(submit)}>
      <Stack space="space.150">
        <Stack space="space.150">
          <UserPicker label="Person" name="person" placeholder="Search for a person" onChange={(user) => setPerson(user)} />
          <Stack space="space.050">
            <Label labelFor={getFieldId('reason')}>Reason (as it should read on an insider list)</Label>
            <Textfield {...register('reason', { required: true, minLength: 3 })} placeholder="For example: reviews the tax structure of the deal" />
            {formState.errors.reason ? <ErrorMessage>Give a reason of at least three characters.</ErrorMessage> : null}
          </Stack>
          <Stack space="space.050">
            <Label labelFor={getFieldId('fn')}>Function (optional)</Label>
            <Textfield {...register('fn')} placeholder="For example: tax adviser" />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="crossing-expiry">Until (optional; Wall ends the crossing after this day)</Label>
            <DatePicker id="crossing-expiry" value={expiry} placeholder="No end date" onChange={(v) => setExpiry(v ?? '')} />
          </Stack>
          {error ? <ErrorMessage>{error}</ErrorMessage> : null}
        </Stack>
        <Inline>
          <Button appearance="primary" type="submit" isDisabled={busy}>{busy ? 'Recording…' : 'Bring over the wall'}</Button>
        </Inline>
      </Stack>
    </Form>
  );
}

function Requests({ view, me, onDone }) {
  const [items, setItems] = useState([]);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(null);
  const load = () => call('listRequests', { wallId: view.wall.wallId }).then(setItems).catch((e) => setError(e.message));
  useEffect(() => {
    load();
  }, [view.at]);
  const decide = async (request, approve) => {
    setError(null);
    try {
      const result = await call('decideRequest', { wallId: view.wall.wallId, requestId: request.requestId, approve });
      setDone(approve ? `${request.name} was brought over the wall through role "${result.role?.roleName}".` : `The request for ${request.name} was declined.`);
      await load();
      onDone();
    } catch (e) {
      setError(e.message);
    }
  };
  if (!items.length && !error) {
    return done ? (
      <SectionMessage appearance="success">
        <Text>{done}</Text>
      </SectionMessage>
    ) : null;
  }
  return (
    <SectionMessage appearance="information" title={`${n(items.length, 'request')} to bring someone over`}>
      <Stack space="space.100">
        {items.map((r) => (
          <Stack key={r.requestId} space="space.050">
            <Text>
              {r.requestedByName} asks to bring {r.name} over the wall{r.expiresAt ? ` until ${fmt(r.expiresAt)}` : ''}: {r.function ? `${r.function}: ` : ''}{r.reason}
              {r.requestedBy === me ? ' You filed this request yourself; a second admin approving it is the stronger record.' : ''}
            </Text>
            <Inline space="space.100">
              <Button appearance="primary" spacing="compact" onClick={() => decide(r, true)}>Approve and grant</Button>
              <Button appearance="subtle" spacing="compact" onClick={() => decide(r, false)}>Decline</Button>
            </Inline>
          </Stack>
        ))}
        {error ? <ErrorMessage>{error}</ErrorMessage> : null}
      </Stack>
    </SectionMessage>
  );
}

function BringOver({ view, me, onDone }) {
  const [formKey, setFormKey] = useState(0);
  const [done, setDone] = useState(null);
  const [error, setError] = useState(null);
  const roles = view.tiers.roles ?? [];

  const setRole = async (option) => {
    setError(null);
    try {
      await call('setCrossingRole', { wallId: view.wall.wallId, roleId: option.value });
      onDone();
    } catch (e) {
      setError(e.message);
    }
  };

  if (!roles.length) {
    return (
      <SectionMessage appearance="warning" title="Wall has no role to add people to">
        <Text>No project role grants Browse projects in this project without also administering it. Grant Browse projects to a project role in the permission scheme, then Wall can bring people over through it.</Text>
      </SectionMessage>
    );
  }
  return (
    <Stack space="space.150">
      <Requests view={view} me={me} onDone={onDone} />
      <Text>Wall adds the person to the project role below as the app, and records the crossing with you as the approver. You cannot approve your own crossing.</Text>
      <Stack space="space.050">
        <Label labelFor="crossing-role">Role Wall adds people to</Label>
        <Select inputId="crossing-role" options={roles.map((r) => ({ label: r.roleName, value: r.roleId }))} value={view.crossingRole ? { label: view.crossingRole.roleName, value: view.crossingRole.roleId } : null} onChange={setRole} />
        {error ? <ErrorMessage>{error}</ErrorMessage> : null}
      </Stack>
      {done ? (
        <SectionMessage appearance="success" title="Crossing recorded">
          <Text>{done}</Text>
        </SectionMessage>
      ) : null}
      <BringOverForm
        key={formKey}
        view={view}
        onGranted={(message) => {
          setDone(message);
          setFormKey((k) => k + 1);
          onDone();
        }}
      />
    </Stack>
  );
}

function RecordUnrecorded({ view, entry, me, onDone }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const { handleSubmit, register, getFieldId } = useForm();
  if (entry.accountId === me) return <Text>This is your own access, so another admin has to record it.</Text>;
  if (!open) {
    return (
      <Inline>
        <Button onClick={() => setOpen(true)}>Record this crossing</Button>
      </Inline>
    );
  }
  const submit = async (values) => {
    setBusy(true);
    setError(null);
    try {
      await call('recordCrossing', { wallId: view.wall.wallId, accountId: entry.accountId, reason: values.reason, fn: values.fn });
      onDone();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Form onSubmit={handleSubmit(submit)}>
      <Stack space="space.100">
        <Text>Recorded with you as the approver{entry.attribution?.found ? `, obtained ${fmt(entry.attribution.at)} as the audit log shows` : ', obtained now (no audit record was found)'}.</Text>
        <Label labelFor={getFieldId('reason')}>Reason</Label>
        <Textfield {...register('reason', { required: true, minLength: 3 })} />
        <Label labelFor={getFieldId('fn')}>Function (optional)</Label>
        <Textfield {...register('fn')} />
        {error ? <ErrorMessage>{error}</ErrorMessage> : null}
        <Inline space="space.100">
          <Button appearance="primary" type="submit" isDisabled={busy}>{busy ? 'Recording…' : 'Record'}</Button>
          <Button appearance="subtle" onClick={() => setOpen(false)}>Cancel</Button>
        </Inline>
      </Stack>
    </Form>
  );
}

function EndCrossing({ crossing, onAsk }) {
  if (crossing.status === 'ended') return null;
  return <Button spacing="compact" onClick={() => onAsk(crossing)}>End</Button>;
}

const WITNESS_LABEL = {
  recorded: ['success', 'Covered by a crossing'],
  unrecorded: ['removed', 'No recorded crossing'],
  'before-wall': ['default', 'Before the wall'],
};

function Witnesses({ data, projectKey }) {
  if (!data) return null;
  const rows = data.people.map((p) => {
    const [appearance, label] = WITNESS_LABEL[p.status] ?? WITNESS_LABEL.recorded;
    return [
      <Text>{p.displayName}</Text>,
      <Text>{p.items.join(', ')}</Text>,
      <Text>{p.status === 'unrecorded' ? `${p.unrecorded} of ${p.count}, first ${fmt(p.firstUnrecordedAt)}` : String(p.count)}</Text>,
      <Lozenge appearance={appearance}>{label}</Lozenge>,
      <Text>{p.canSeeNow ? 'Yes' : 'No'}</Text>,
    ];
  });
  const t = table(['Person', 'Commented on', 'Comments', 'At the time', 'Can see now'], rows);
  return (
    <Stack space="space.100">
      <Heading as="h4" size="xsmall">Graph witnesses</Heading>
      <Text>
        Whoever commented on walled work had the inside information at that moment, so a recorded crossing should cover every comment. Wall reads the comments the graph has seen on the {n(data.itemsRead, 'most recently updated work item')} in {projectKey} (comments updated in the last year) and checks each one against the ledger. This also catches someone who was let in and out again between two checks: the comment stays behind.
        {data.olderItemsNotRead ? ' Older work items were not read.' : ''}
      </Text>
      {data.unrecordedPeople ? (
        <SectionMessage appearance="warning" title={`${n(data.unrecordedPeople, 'person', 'people')} commented without a recorded crossing`}>
          <Text>
            No crossing in the ledger covered {n(data.unrecordedComments, 'comment')} on walled work. If the person can still see the project, the Drift tab shows how they got in and lets another admin record it; if not, the comment is the evidence that they were inside.
          </Text>
        </SectionMessage>
      ) : null}
      {data.people.length ? (
        <DynamicTable head={t.head} rows={t.rows} />
      ) : (
        <Text>The graph has not seen comments on {projectKey}'s work items{data.itemsRead ? '' : ' (it has not seen the work items yet)'}.</Text>
      )}
    </Stack>
  );
}

function Engagement({ view }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      setData(await call('engagement', { wallId: view.wall.wallId }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const rows = (data?.people ?? []).map((p) =>
    p.visible
      ? [
          <Text>{p.displayName}</Text>,
          <Text>{p.assigned.length ? p.assigned.join(', ') : '-'}</Text>,
          <Text>{p.reported.length ? p.reported.join(', ') : '-'}</Text>,
          <Text>{p.teams.length ? p.teams.slice(0, 3).join(', ') + (p.teams.length > 3 ? ` +${p.teams.length - 3}` : '') : '-'}</Text>,
        ]
      : [<Text>{p.displayName}</Text>, <Lozenge>Not visible in the graph</Lozenge>, <Text>-</Text>, <Text>-</Text>],
  );
  const t = table(['Person', 'Assigned here', 'Reported here', 'Teams'], rows);
  return (
    <Stack space="space.150">
      <Text>Who actually works in {view.wall.projectKey}, as the Teamwork Graph has observed it: work assigned to and reported by each person who can see the project, and their teams. Read as you, so it shows only what you may see; new activity appears within minutes.</Text>
      <Inline>
        <Button isDisabled={busy} onClick={load}>{busy ? 'Reading the Teamwork Graph…' : data ? 'Read again' : 'Read engagement from the Teamwork Graph'}</Button>
      </Inline>
      {error ? <SectionMessage appearance="error" title="The Teamwork Graph could not be read"><Text>{error}</Text></SectionMessage> : null}
      {data ? (
        <Stack space="space.100">
          {!data.callerInside ? (
            <SectionMessage appearance="information" title="You are outside this wall">
              <Text>The graph only shows you what you may see, so it shows nothing from this project. That is need-to-know working; an insider sees the evidence.</Text>
            </SectionMessage>
          ) : null}
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance="discovery">Observed</Lozenge>
            <Text>
              {n(data.active, 'person', 'people')} of {data.checked} with work here.{data.projectTeams.length ? ` Teams linked to the project: ${data.projectTeams.join(', ')}.` : ''}
              {data.skipped ? ` ${data.skipped} more not read.` : ''}
            </Text>
          </Inline>
          <Text>
            {data.projectItems.length
              ? `The graph has seen ${n(data.projectItems.length, 'work item')} in ${view.wall.projectKey}: ${data.projectItems.slice(0, 12).join(', ')}${data.projectItems.length > 12 ? '…' : ''}.`
              : `The graph has not seen work items in ${view.wall.projectKey} yet.`}
            {data.notVisible ? ` ${n(data.notVisible, 'account')} could not be read from the graph (sample accounts on demo sites often cannot).` : ''}
          </Text>
          <DynamicTable head={t.head} rows={t.rows} />
          {data.callerInside ? <Witnesses data={data.witnesses} projectKey={view.wall.projectKey} /> : null}
          {data.errors.length ? <Text>The graph refused some queries: {data.errors.join(' | ')}</Text> : null}
        </Stack>
      ) : null}
    </Stack>
  );
}

function Export({ view }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const prepare = async () => {
    setBusy(true);
    setError(null);
    try {
      setData(await call('exportLists', { wallId: view.wall.wallId }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Stack space="space.150">
      <Text>
        The insider list is laid out after Annex I, Template 1 of Commission Implementing Regulation (EU) 2026/1291: one row per crossing, times in UTC. Names and professional phone numbers are left blank for offline entry, and the national identification number or date of birth column is always blank: Wall stores neither. The evidence file carries the ledger facts behind each row. This helps keep records; it is not legal advice.
      </Text>
      <Inline>
        <Button appearance="primary" isDisabled={busy} onClick={prepare}>{busy ? 'Preparing…' : data ? 'Prepare again' : 'Prepare the export'}</Button>
      </Inline>
      {error ? <SectionMessage appearance="error" title="The export was not prepared"><Text>{error}</Text></SectionMessage> : null}
      {data ? (
        <Stack space="space.150">
          {data.warnings.length ? (
            <SectionMessage appearance="warning" title="Fix before sending">
              <Stack space="space.050">
                {data.warnings.map((w) => <Text key={w.code}>{w.message}</Text>)}
              </Stack>
            </SectionMessage>
          ) : null}
          <Text>{n(data.rows, 'row')}. Ledger head {short(data.ledgerHead?.hash)} (record {data.ledgerHead?.seq}). Copy each block into a .csv file, for example {data.fileStem}.csv.</Text>
          <Heading as="h4" size="xsmall">Insider list</Heading>
          <CodeBlock language="text" text={data.insiderCsv} shouldWrapLongLines />
          <Heading as="h4" size="xsmall">Evidence</Heading>
          <CodeBlock language="text" text={data.evidenceCsv} shouldWrapLongLines />
        </Stack>
      ) : null}
    </Stack>
  );
}

function CanSee({ view }) {
  const byAccount = new Map(view.crossings.filter((c) => c.status !== 'ended').map((c) => [c.accountId, c]));
  const people = view.tiers.canSee.filter((p) => p.accountType !== 'app');
  const apps = view.tiers.canSee.filter((p) => p.accountType === 'app');
  const appTable = table(['App account', 'Through', 'Evidence'], apps.map((p) => [<Person p={p} />, <Text>{p.routeText.join('; ')}</Text>, <Evidence level={p.evidence} />]));
  const { head, rows } = table(
    ['Person', 'Through', 'Evidence', 'Crossing'],
    people.map((p) => {
      const crossing = byAccount.get(p.accountId);
      const [appearance, text] = crossing ? STATUS[crossing.status] ?? ['default', crossing.status] : p.accountType === 'app' ? ['new', 'App account'] : ['removed', 'Not recorded'];
      return [<Person p={p} />, <Text>{p.routeText.join('; ')}</Text>, <Evidence level={p.evidence} />, <Lozenge appearance={appearance}>{text}</Lozenge>];
    }),
  );
  const check = view.jiraCheck;
  return (
    <Stack space="space.150">
      {view.tiers.openings.length ? (
        <SectionMessage appearance="error" title="This project is not sealed">
          <Text>{view.tiers.openings.map((o) => `${o.label} (${o.tier === 'can-see' ? 'can see it' : 'can administer it'})`).join('; ')}</Text>
        </SectionMessage>
      ) : null}
      {people.length ? <DynamicTable head={head} rows={rows} /> : <Text>No person can see the project through a named grant.</Text>}
      {apps.length ? (
        <Stack space="space.050">
          <Heading as="h4" size="xsmall">App accounts ({apps.length})</Heading>
          <DynamicTable head={appTable.head} rows={appTable.rows} rowsPerPage={10} />
        </Stack>
      ) : null}
      {check?.available ? (
        <Text>
          Jira's own list of who can browse the project confirms {check.confirmed.length} of {n(check.confirmed.length + check.onlyInModel.length, 'account')} the scheme names.
          {check.onlyInModel.length ? ` Not in Jira's list: ${check.onlyInModel.length} (usually inactive accounts).` : ''}
          {check.onlyInJira.length ? ` ${check.onlyInJira.length} more ${check.onlyInJira.length === 1 ? 'is' : 'are'} in Jira's list only, shown above with the grant that lets them in.` : ''}
        </Text>
      ) : null}
    </Stack>
  );
}

function CanChange({ view }) {
  const names = new Map(view.tiers.canChange.filter((p) => p.accountId).map((p) => [p.accountId, p.displayName]));
  const apps = view.tiers.canChange.filter((p) => p.accountType === 'app');
  const others = view.tiers.canChange.filter((p) => p.accountType !== 'app');
  const appTable = table(
    ['App account', 'What it can do', 'Can see it now'],
    apps.map((p) => [<Person p={p} />, <Text>{p.powers.map((x) => POWER[x.power] ?? x.power).join('; ')}</Text>, <Text>{p.canSee ? 'Yes' : 'No'}</Text>]),
  );
  const { head, rows } = table(
    ['Who', 'What they can do', 'Evidence', 'Can see it now'],
    others.map((p) => [
      <Person p={p} />,
      <Text>{p.powers.map((x) => POWER[x.power] ?? x.power).join('; ')}</Text>,
      <Evidence level={p.evidence} />,
      <Text>{p.canSee == null ? '-' : p.canSee ? 'Yes' : 'No'}</Text>,
    ]),
  );
  return (
    <Stack space="space.150">
      {view.tiers.selfAdmit.length ? (
        <SectionMessage appearance="warning" title={`${n(view.tiers.selfAdmit.length, 'admin')} can let themselves in`}>
          <Text>{view.tiers.selfAdmit.map((id) => names.get(id) ?? id).join(', ')} cannot see the project now but can change who sees it. Wall flags it, and names who did it, if they do.</Text>
        </SectionMessage>
      ) : null}
      <DynamicTable head={head} rows={rows} />
      {apps.length ? (
        <Stack space="space.050">
          <Heading as="h4" size="xsmall">App accounts ({apps.length})</Heading>
          <DynamicTable head={appTable.head} rows={appTable.rows} rowsPerPage={10} />
        </Stack>
      ) : null}
      <Text>
        Jira has no list of its admins: Wall checked {n(view.adminCheck?.checked ?? 0, 'account')} with Jira's permission check
        {view.adminCheck?.complete ? '' : ' (not everyone it found)'}. Organization admins and group managers are not visible to apps.
      </Text>
      {view.tiers.sharedScheme.length ? <Text>The permission scheme is shared with {view.tiers.sharedScheme.join(', ')}: a change made for those projects changes this wall too.</Text> : null}
    </Stack>
  );
}

function Drift({ view, me, reload }) {
  const d = view.drift;
  if (!d) return <Text>{view.tiers.reason}</Text>;
  return (
    <Stack space="space.150">
      <SectionMessage
        appearance={d.status === 'intact' ? 'success' : 'error'}
        title={
          d.status === 'intact'
            ? 'Everyone who can see the project has a recorded crossing'
            : d.summary.unrecorded || d.summary.overstay
              ? 'Access and ledger disagree'
              : 'The permission scheme lets a whole class of people in'
        }
      >
        <Text>
          Checked {fmt(d.at)}. Recorded crossings: {d.summary.recorded} of {n(d.summary.people, 'person', 'people')}; {d.summary.unrecorded} unrecorded; {n(d.summary.overstay, 'overstay')}
          {d.summary.openings ? `; ${n(d.summary.openings, 'opening')} in the scheme` : ''}.
        </Text>
      </SectionMessage>
      {d.unrecorded.map((u) => (
        <SectionMessage key={u.accountId} appearance="warning" title={`${u.displayName} can see the project without a recorded crossing`}>
          <Stack space="space.100">
            <Text>{u.attribution.sentence}</Text>
            <RecordUnrecorded view={view} entry={u} me={me} onDone={reload} />
          </Stack>
        </SectionMessage>
      ))}
      {d.overstay.map((o) => (
        <SectionMessage key={o.accountId} appearance="warning" title={`${o.displayName}'s crossing expired ${fmt(o.expiresAt)} but access remains`}>
          <Text>Remove the access, or extend the crossing with a new approval.</Text>
        </SectionMessage>
      ))}
      {d.extraRoutes.map((e) => (
        <SectionMessage key={e.accountId} appearance="information" title="More than one way in">
          <Text>{e.sentence}</Text>
        </SectionMessage>
      ))}
      {d.stale.length ? <Text>{n(d.stale.length, 'recorded crossing')} no longer {d.stale.length === 1 ? 'has' : 'have'} access in Jira; end {d.stale.length === 1 ? 'it' : 'them'} in the ledger.</Text> : null}
      {d.unacknowledged.length ? <Text>{n(d.unacknowledged.length, 'person', 'people')} {d.unacknowledged.length === 1 ? 'has' : 'have'} not acknowledged their duties within 48 hours.</Text> : null}
      {view.audit.error ? (
        <SectionMessage appearance="warning" title="The audit log could not be read">
          <Text>Unrecorded crossings are found but not attributed. Jira answered: {view.audit.error.message}</Text>
        </SectionMessage>
      ) : (
        <Text>
          {view.audit.read >= 1000
            ? 'Attribution read the latest 1,000 audit records (the most Jira returns in one read); older changes are not attributed.'
            : `Attribution read ${n(view.audit.read, 'audit record')} since the wall was raised.`}
        </Text>
      )}
    </Stack>
  );
}

function Ledger({ view, reload }) {
  const v = view.verification;
  const [ending, setEnding] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const end = async () => {
    setBusy(true);
    try {
      const result = await call('endCrossing', { wallId: view.wall.wallId, crossingId: ending.crossingId });
      setNotice({ ok: true, text: `${ending.displayName}'s crossing is ended${result.removedFromRole ? ` and they were removed from role "${result.route.roleName}"` : ''}.` });
      setEnding(null);
      reload();
    } catch (e) {
      setNotice({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };
  const crossings = table(
    ['Person', 'Through', 'Function and reason', 'Obtained', 'Until', 'Acknowledged', 'Status', ''],
    view.crossings.map((c) => {
      const [appearance, text] = STATUS[c.status] ?? ['default', c.status];
      return [
        <Person p={c} />,
        <Text>{c.routeText}</Text>,
        <Text>{c.baseline ? 'Held access when the wall was raised' : `${c.function ? `${c.function}: ` : ''}${c.reason}`}</Text>,
        <Text>{fmt(c.obtainedAt)}</Text>,
        <Text>{c.endedAt ? `Ended ${fmt(c.endedAt)}` : fmt(c.expiresAt) || '-'}</Text>,
        <Text>{fmt(c.acknowledgedAt) || '-'}</Text>,
        <Lozenge appearance={appearance}>{text}</Lozenge>,
        <EndCrossing crossing={c} onAsk={(x) => { setNotice(null); setEnding(x); }} />,
      ];
    }),
  );
  const records = table(
    ['#', 'Record', 'Written', 'SHA-256'],
    view.records.map((r) => [<Text>{r.seq}</Text>, <Text>{r.type}</Text>, <Text>{fmt(r.at)}</Text>, <Text>{short(r.hash)}</Text>]),
  );
  return (
    <Stack space="space.150">
      <SectionMessage appearance={v.ok ? 'success' : 'error'} title={v.ok ? `The ledger verifies: ${n(v.length, 'record')}, chain intact${v.anchored ? ', matches the saved head' : ''}` : 'The ledger does not verify'}>
        <Text>{v.ok ? `Head ${short(v.head?.hash)} (record ${v.head?.seq}).` : v.problems.map((p) => p.message).join(' ')}</Text>
      </SectionMessage>
      {ending ? (
        <SectionMessage appearance="warning" title={`End ${ending.displayName}'s crossing?`}>
          <Stack space="space.100">
            <Text>{ending.route?.kind === 'role' ? `Wall removes them from role "${ending.route.roleName}" and records the end.` : 'Wall records the end. Their access comes from elsewhere, so remove it in Jira too.'}</Text>
            <Inline space="space.100">
              <Button appearance="danger" isDisabled={busy} onClick={end}>{busy ? 'Ending…' : ending.route?.kind === 'role' ? 'Remove access and end' : 'End the crossing'}</Button>
              <Button appearance="subtle" onClick={() => setEnding(null)}>Cancel</Button>
            </Inline>
          </Stack>
        </SectionMessage>
      ) : null}
      {notice ? <SectionMessage appearance={notice.ok ? 'success' : 'error'}><Text>{notice.text}</Text></SectionMessage> : null}
      <DynamicTable head={crossings.head} rows={crossings.rows} />
      <Heading as="h4" size="xsmall">Records</Heading>
      <DynamicTable head={records.head} rows={records.rows} rowsPerPage={10} />
      {view.certificate ? <Text>Certificate {short(view.certificate.certificateHash)} binds this scan, both tiers and the ledger head.</Text> : null}
    </Stack>
  );
}

function DeleteWall({ wall, onDeleted }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const { handleSubmit, register, getFieldId } = useForm();
  if (!open) {
    return (
      <Inline>
        <Button appearance="subtle" onClick={() => setOpen(true)}>Delete this wall…</Button>
      </Inline>
    );
  }
  const remove = async (values) => {
    setBusy(true);
    setError(null);
    try {
      await call('deleteWall', { wallId: wall.wallId, confirmKey: values.confirmKey });
      onDeleted();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <SectionMessage appearance="warning" title="Delete this wall and its whole ledger">
      <Form onSubmit={handleSubmit(remove)}>
        <Stack space="space.100">
          <Text>This permanently deletes the wall, every ledger record and every scan summary for {wall.projectKey}. It cannot be undone. Nobody's access in Jira changes. Keep an export first if the records must be retained.</Text>
          <Label labelFor={getFieldId('confirmKey')}>Type {wall.projectKey} to confirm</Label>
          <Textfield {...register('confirmKey', { required: true })} />
          {error ? <ErrorMessage>{error}</ErrorMessage> : null}
          <Inline space="space.100">
            <Button appearance="danger" type="submit" isDisabled={busy}>{busy ? 'Deleting…' : 'Delete permanently'}</Button>
            <Button appearance="subtle" onClick={() => setOpen(false)}>Cancel</Button>
          </Inline>
        </Stack>
      </Form>
    </SectionMessage>
  );
}

function WallPage({ wallId, me, onBack }) {
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setView(await call('wallView', { wallId }));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
  }, [wallId]);

  return (
    <Stack space="space.200">
      <Inline space="space.100">
        <Button appearance="subtle" onClick={onBack}>All walls</Button>
        <Button isDisabled={loading} onClick={load}>{loading ? 'Checking…' : 'Check now'}</Button>
      </Inline>
      {error ? <SectionMessage appearance="error" title="The wall could not be read"><Text>{error}</Text></SectionMessage> : null}
      {!view ? (
        <Spinner label="Reading the project, the ledger and the audit log" />
      ) : (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Heading as="h2" size="medium">{view.wall.projectKey}{view.wall.codeName ? ` · ${view.wall.codeName}` : ''}</Heading>
            {view.drift ? <Lozenge appearance={view.drift.status === 'intact' ? 'success' : 'removed'} isBold>{view.drift.status === 'intact' ? 'Intact' : 'Drift'}</Lozenge> : null}
            {view.tiers.sealed === false ? <Lozenge appearance="removed">Not sealed</Lozenge> : null}
          </Inline>
          <Text>{view.wall.subject}</Text>
          <Text>
            {n((view.tiers.counts?.canSee ?? 0) - (view.tiers.counts?.canSeeApps ?? 0), 'person', 'people')} and {n(view.tiers.counts?.canSeeApps ?? 0, 'app')} can see it · {n(view.tiers.counts?.canChangePeople ?? 0, 'account')} can change who sees it · wall raised {fmt(view.wall.raisedAt)}
          </Text>
          <Tabs id="wall-tabs">
            <TabList>
              <Tab>Who can see</Tab>
              <Tab>Who can change it</Tab>
              <Tab>Drift</Tab>
              <Tab>Ledger</Tab>
              <Tab>Bring someone over</Tab>
              <Tab>Engagement</Tab>
              <Tab>Export</Tab>
            </TabList>
            <TabPanel>
              <Box padding="space.150"><CanSee view={view} /></Box>
            </TabPanel>
            <TabPanel>
              <Box padding="space.150"><CanChange view={view} /></Box>
            </TabPanel>
            <TabPanel>
              <Box padding="space.150"><Drift view={view} me={me} reload={load} /></Box>
            </TabPanel>
            <TabPanel>
              <Box padding="space.150"><Ledger view={view} reload={load} /></Box>
            </TabPanel>
            <TabPanel>
              <Box padding="space.150"><BringOver view={view} me={me} onDone={load} /></Box>
            </TabPanel>
            <TabPanel>
              <Box padding="space.150"><Engagement view={view} /></Box>
            </TabPanel>
            <TabPanel>
              <Box padding="space.150"><Export view={view} /></Box>
            </TabPanel>
          </Tabs>
          <DeleteWall wall={view.wall} onDeleted={onBack} />
        </Stack>
      )}
    </Stack>
  );
}

// ---------------------------------------------------------------------------

function LabCard({ onOpen, onChanged }) {
  const [lab, setLab] = useState(undefined);
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState(null);

  const load = () => call('labState').then(setLab).catch(() => setLab(null));
  useEffect(() => {
    load();
  }, []);

  const create = async () => {
    setBusy('create');
    setMessage(null);
    try {
      const result = await call('createLab');
      await load();
      onChanged();
      if (result.warnings?.length) setMessage({ kind: 'warning', text: `Created, with notes: ${result.warnings.join(' ')}` });
      else onOpen(result.wallId);
    } catch (e) {
      setMessage({ kind: 'error', text: e.message });
      await load();
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy('remove');
    setMessage(null);
    try {
      const result = await call('removeLab');
      setMessage(
        result.failed.length
          ? { kind: 'error', text: `Removed ${result.removed.join(', ')}; could not remove ${result.failed.join(', ')}.` }
          : { kind: 'success', text: 'The Lab and everything it created are removed.' },
      );
      setConfirm(false);
      await load();
      onChanged();
    } catch (e) {
      setMessage({ kind: 'error', text: e.message });
    } finally {
      setBusy(null);
    }
  };

  if (lab === undefined) return null;
  const note = message ? (
    <SectionMessage appearance={message.kind}>
      <Text>{message.text}</Text>
    </SectionMessage>
  ) : null;
  if (lab?.partial) {
    return (
      <SectionMessage appearance="warning" title="An earlier Lab attempt stopped halfway">
        <Stack space="space.100">
          <Text>It left a project role or a permission scheme behind. Remove them, then create the Lab again.</Text>
          {note}
          <Inline>
            <Button appearance="primary" isDisabled={busy === 'remove'} onClick={remove}>{busy === 'remove' ? 'Removing…' : 'Remove what was left'}</Button>
          </Inline>
        </Stack>
      </SectionMessage>
    );
  }
  return (
    <SectionMessage appearance="discovery" title={lab ? `The Lab is set up: ${lab.projectKey}` : 'Try Wall on sample data'}>
      <Stack space="space.100">
        {lab ? (
          <Text>
            Project Falcon (Wall Lab) is walled with three weeks of sample history. You can administer it but not see it: open {lab.projectKey} &gt; Project settings &gt; People, add yourself to "Walled (Wall Lab)", then click Check now on the wall and watch Wall name you.
          </Text>
        ) : (
          <Text>
            The Lab creates "Project Falcon (Wall Lab)": a company-managed project with its own permission scheme and role, a few sample work items, and a wall with three weeks of sample history (people on this site play the current insiders; named personas fill the past). You can administer it but not see it, so you can test the moment an admin lets themselves in. On a site where you are the only person, the history is all personas and nobody is inside yet: add yourself on the People screen to see Wall catch it. One click removes everything it created.
          </Text>
        )}
        {note}
        <Inline space="space.100">
          {lab ? (
            <>
              <Button appearance="primary" onClick={() => onOpen(lab.projectId)}>Open the Lab wall</Button>
              {confirm ? (
                <>
                  <Button appearance="danger" isDisabled={busy === 'remove'} onClick={remove}>{busy === 'remove' ? 'Removing…' : 'Remove the project, scheme, role and wall'}</Button>
                  <Button appearance="subtle" onClick={() => setConfirm(false)}>Cancel</Button>
                </>
              ) : (
                <Button appearance="subtle" onClick={() => setConfirm(true)}>Remove the Lab…</Button>
              )}
            </>
          ) : (
            <Button appearance="primary" isDisabled={busy === 'create'} onClick={create}>{busy === 'create' ? 'Creating the Lab…' : 'Create the Lab'}</Button>
          )}
        </Inline>
      </Stack>
    </SectionMessage>
  );
}

const App = () => {
  const [me, setMe] = useState(null);
  const [walls, setWalls] = useState(null);
  const [open, setOpen] = useState(null);
  const [raising, setRaising] = useState(false);
  const [error, setError] = useState(null);

  const loadWalls = () =>
    call('listWalls')
      .then(setWalls)
      .catch((e) => setError(e.message));
  useEffect(() => {
    loadWalls();
    call('whoAmI')
      .then((r) => setMe(r.accountId))
      .catch(() => setMe(null));
  }, []);

  if (open) {
    return (
      <WallPage
        wallId={open}
        me={me}
        onBack={() => {
          setOpen(null);
          loadWalls();
        }}
      />
    );
  }
  return (
    <Stack space="space.200">
      <Heading as="h2" size="medium">Walls</Heading>
      <Text>A wall keeps a need-to-know project walled: who can see it, who can change that, and a hash-chained ledger of every crossing. Wall helps keep the records; it does not make anyone compliant with anything by itself.</Text>
      {error ? <SectionMessage appearance="error" title="Wall could not load"><Text>{error}</Text></SectionMessage> : null}
      {walls ? <WallList walls={walls} onOpen={setOpen} /> : error ? null : <Spinner label="Loading walls" />}
      <LabCard onOpen={setOpen} onChanged={loadWalls} />
      {raising ? (
        <Box padding="space.150">
          <Heading as="h3" size="small">Raise a wall</Heading>
          <RaiseWall
            onRaised={(wallId) => {
              setRaising(false);
              setOpen(wallId);
            }}
          />
        </Box>
      ) : (
        <Inline>
          <Button appearance="primary" onClick={() => setRaising(true)}>Raise a wall</Button>
        </Inline>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
