---
name: wall-check
description: Check a person against a walled Jira project before sharing its work, assigning it, adding a watcher or mentioning someone in it. Use whenever an agent is about to expose work in a project that may hold inside information, such as a merger, a takeover or an unannounced result.
allowed-tools: wall-check-person wall-who-knows
---

# Wall check

Some Jira projects are walled: only people who have been brought over the wall, with a recorded reason and approval, should see their work. Wall keeps that record. This skill makes sure an agent asks Wall before it exposes walled work to someone.

## When to use

Before you, as an agent:

- share a work item, a link to it, or its content with a person;
- assign a work item to a person, or add them as a watcher or reviewer;
- mention a person in a work item or comment;
- copy content from one project into another that more people can see.

## Steps

1. Find the Jira project key of the work (for example `WALLAB`) and the person (full name or Atlassian account id).
2. Call `wall-check-person` with `projectKey` and `person`.
3. Act on the `verdict`:
   - `outside`: do not share, assign or mention. Tell the user that the person is outside the wall and that a Jira admin has to bring them over first (the Wall agent can file the request).
   - `inside-unrecorded`: the person can see the project without a recorded crossing. Do not share more; tell the user that a Jira admin should record or remove that access in Wall.
   - `inside-pending`: the person is inside, but the crossing is not acknowledged yet or is past its end date. Ask the user to check with a Jira admin before sharing more.
   - `inside-recorded`: the person is inside with an acknowledged crossing. Go ahead.
4. Quote Wall's `advice` sentence to the user; do not soften it.
5. If the action answers that the project has no wall, Wall has no objection; follow your usual rules.
6. If the action returns any other error, say what it says and do not share until it is resolved.

To answer "who already knows about this project?", call `wall-who-knows` with the project key; add `at` (YYYY-MM-DD) for a past date.

## Notes

- Wall answers Jira admins only. If the user is not one, Wall says so; do not work around it.
- Wall keeps records; it is not legal advice.
- The same tools are available outside Rovo through the Atlassian MCP server (Wall's `rovo:mcp` module exposes `wall-who-knows`, `wall-check-person` and `wall-drift`), so a third-party agent can load this file and follow the same steps.
