// Engagement evidence from Atlassian's Teamwork Graph: what the people inside a wall
// actually did in the walled project (work assigned to them, work they reported), the
// teams they belong to, and who commented on the project's work items (checked against
// the ledger as graph witnesses). Forge apps can read the graph only as the signed-in user,
// so results are filtered by what that person may see; Wall labels them "Observed".
//
// `request(query, variables, operationName)` resolves to the GraphQL body { data, errors }.

const PAGE = 25;
// The graph takes ISO-8601 durations in days (it refuses years).
export const COMMENT_LOOKBACK = 'P365D';

const QUERIES = {
  assigned: {
    field: 'atlassianUserAssignedJiraWorkItems',
    query: `query wall_assigned($userId: ID!) {
  atlassianUserAssignedJiraWorkItems(userId: $userId, first: ${PAGE}) {
    edges { node { __typename ... on JiraWorkItem { id key } } }
  }
}`,
  },
  reported: {
    field: 'atlassianUserReportedJiraWorkItems',
    query: `query wall_reported($userId: ID!) {
  atlassianUserReportedJiraWorkItems(userId: $userId, first: ${PAGE}) {
    edges { node { __typename ... on JiraWorkItem { id key } } }
  }
}`,
  },
  teams: {
    field: 'atlassianUserInTeams',
    query: `query wall_userTeams($userId: ID!) {
  atlassianUserInTeams(userId: $userId, first: ${PAGE}) {
    edges { node { __typename ... on AtlassianTeam { id displayName } } }
  }
}`,
  },
  spaceItems: {
    field: 'jiraSpaceWorkItems',
    query: `query wall_spaceItems($spaceAri: ID!) {
  jiraSpaceWorkItems(spaceAri: $spaceAri, first: ${PAGE}) {
    edges { node { __typename ... on JiraWorkItem { id key } } }
  }
}`,
  },
  comments: {
    field: 'jiraWorkItemComments',
    query: `query wall_comments($id: ID!, $since: String!) {
  jiraWorkItemComments(id: $id, since: $since, first: ${PAGE}) {
    edges { node { __typename ... on JiraWorkItemComment { id createdAt author { __typename id ... on AtlassianUser { accountId } } } } }
  }
}`,
  },
  spaceTeams: {
    field: 'atlassianTeamsBySpace',
    query: `query wall_spaceTeams($spaceAri: ID!) {
  atlassianTeamsBySpace(spaceAri: $spaceAri, first: ${PAGE}) {
    edges { node { __typename ... on AtlassianTeam { id displayName } } }
  }
}`,
  },
};

async function run(request, name, variables) {
  const spec = QUERIES[name];
  try {
    const body = await request(spec.query, variables, spec.query.match(/query (\w+)/)[1]);
    if (body?.errors?.length) return { nodes: [], error: body.errors.map((e) => e.message).join('; ') };
    return { nodes: (body?.data?.[spec.field]?.edges ?? []).map((e) => e.node), error: null };
  } catch (error) {
    return { nodes: [], error: error.message ?? 'request failed' };
  }
}

/** The account id of a graph user: the accountId field, or the end of a user ARI. */
function accountIdOf(user) {
  if (!user) return null;
  if (user.accountId) return user.accountId;
  const id = String(user.id ?? '');
  return id.startsWith('ari:cloud:identity::user/') ? id.slice('ari:cloud:identity::user/'.length) : null;
}

/**
 * Comments on work items, read four items at a time.
 * @param {{ request: Function, items: { id: string, key: string }[], since?: string }} input
 */
export async function itemComments({ request, items, since = COMMENT_LOOKBACK }) {
  const comments = [];
  const errors = [];
  for (let i = 0; i < items.length; i += 4) {
    const batch = await Promise.all(items.slice(i, i + 4).map(async (item) => ({ item, answer: await run(request, 'comments', { id: item.id, since }) })));
    for (const { item, answer } of batch) {
      if (answer.error) errors.push(answer.error);
      for (const node of answer.nodes) {
        const accountId = accountIdOf(node?.author);
        if (accountId && node.createdAt) comments.push({ itemKey: item.key, commentId: node.id ?? null, accountId, createdAt: node.createdAt });
      }
    }
  }
  return { comments, read: items.length, errors };
}

const walledItems = (nodes, projectKey) => nodes.filter((n) => n?.id && typeof n.key === 'string' && n.key.startsWith(`${projectKey}-`));

/**
 * Comments on the most recently updated work items of a project (the graph witnesses), without the per-person reads.
 * @param {{ request: Function, cloudId: string, projectId: string, projectKey: string, items?: { id: string, key: string }[],
 *           itemLimit?: number }} input  items: work items to read (graph ids); without them, the graph's own list of the project's items
 */
export async function projectComments({ request, cloudId, projectId, projectKey, items: given, itemLimit = 20 }) {
  const spaceItems = given?.length ? { nodes: [], error: null } : await run(request, 'spaceItems', { spaceAri: `ari:cloud:jira:${cloudId}:project/${projectId}` });
  const items = given?.length ? given : walledItems(spaceItems.nodes, projectKey);
  const witnessed = await itemComments({ request, items: items.slice(0, itemLimit) });
  return {
    comments: witnessed.comments,
    itemsRead: witnessed.read,
    itemsSkipped: Math.max(items.length - witnessed.read, 0),
    lookback: COMMENT_LOOKBACK,
    errors: [spaceItems.error, ...witnessed.errors].filter(Boolean),
  };
}

/**
 * Engagement of the people inside a wall, observed in the Teamwork Graph.
 * @param {{ request: Function, cloudId: string, projectId: string, projectKey: string,
 *           people: { accountId: string, displayName?: string }[], limit?: number, itemLimit?: number,
 *           commentItems?: { id: string, key: string }[] }} input
 *   commentItems: the work items whose comments are read (graph ids, from Jira's search); without them, the graph's list
 */
export async function engagement({ request, cloudId, projectId, projectKey, people, limit = 12, itemLimit = 20, commentItems }) {
  const inProject = (nodes) => nodes.filter((n) => typeof n.key === 'string' && n.key.startsWith(`${projectKey}-`)).map((n) => n.key).sort();
  const chosen = people.slice(0, limit);
  const rows = [];
  // Four people at a time keeps well under the graph's rate limit.
  for (let i = 0; i < chosen.length; i += 4) {
    const batch = await Promise.all(
      chosen.slice(i, i + 4).map(async (person) => {
        const userId = `ari:cloud:identity::user/${person.accountId}`;
        const [assigned, reported, teams] = await Promise.all([run(request, 'assigned', { userId }), run(request, 'reported', { userId }), run(request, 'teams', { userId })]);
        const errors = [assigned.error, reported.error, teams.error].filter(Boolean);
        return {
          accountId: person.accountId,
          displayName: person.displayName ?? person.accountId,
          assigned: inProject(assigned.nodes),
          reported: inProject(reported.nodes),
          teams: teams.nodes.map((t) => t.displayName).filter(Boolean),
          // Some accounts (for example sample users on demo sites) are refused by the graph.
          visible: errors.length < 3,
          errors,
        };
      }),
    );
    rows.push(...batch);
  }
  const spaceAri = `ari:cloud:jira:${cloudId}:project/${projectId}`;
  const [spaceTeams, spaceItems] = await Promise.all([run(request, 'spaceTeams', { spaceAri }), run(request, 'spaceItems', { spaceAri })]);
  // The most recently updated work items of the project; their comments are the graph witnesses. The graph can be
  // slow to list a project's items even when it already holds their comments, so Jira's own search comes first.
  const items = commentItems?.length ? commentItems : walledItems(spaceItems.nodes, projectKey);
  const witnessed = await itemComments({ request, items: items.slice(0, itemLimit) });
  return {
    evidence: 'observed',
    projectTeams: spaceTeams.nodes.map((t) => t.displayName).filter(Boolean),
    projectItems: spaceItems.nodes.map((n) => n.key).filter(Boolean),
    people: rows,
    checked: rows.length,
    skipped: Math.max(people.length - chosen.length, 0),
    active: rows.filter((r) => r.assigned.length || r.reported.length).length,
    notVisible: rows.filter((r) => !r.visible).length,
    comments: witnessed.comments,
    commentItemsRead: witnessed.read,
    commentItemsSkipped: Math.max(items.length - witnessed.read, 0),
    commentLookback: COMMENT_LOOKBACK,
    errors: [...new Set([spaceTeams.error, spaceItems.error, ...rows.flatMap((r) => r.errors), ...witnessed.errors].filter(Boolean))],
  };
}
