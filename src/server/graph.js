// Engagement evidence from Atlassian's Teamwork Graph: what the people inside a wall
// actually did in the walled project (work assigned to them, work they reported) and
// the teams they belong to. Forge apps can read the graph only as the signed-in user,
// so results are filtered by what that person may see; Wall labels them "Observed".
//
// `request(query, variables, operationName)` resolves to the GraphQL body { data, errors }.

const PAGE = 25;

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

/**
 * Engagement of the people inside a wall, observed in the Teamwork Graph.
 * @param {{ request: Function, cloudId: string, projectId: string, projectKey: string,
 *           people: { accountId: string, displayName?: string }[], limit?: number }} input
 */
export async function engagement({ request, cloudId, projectId, projectKey, people, limit = 12 }) {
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
  return {
    evidence: 'observed',
    projectTeams: spaceTeams.nodes.map((t) => t.displayName).filter(Boolean),
    projectItems: spaceItems.nodes.map((n) => n.key).filter(Boolean),
    people: rows,
    checked: rows.length,
    skipped: Math.max(people.length - chosen.length, 0),
    active: rows.filter((r) => r.assigned.length || r.reported.length).length,
    notVisible: rows.filter((r) => !r.visible).length,
    errors: [...new Set([spaceTeams.error, spaceItems.error, ...rows.flatMap((r) => r.errors)].filter(Boolean))],
  };
}
