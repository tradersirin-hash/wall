// Graph witnesses: comments that Atlassian's Teamwork Graph has seen on walled work
// items, checked against the ledger.
//
// Whoever commented on walled work had the inside information at that moment, so a
// recorded crossing should cover the time of the comment. Drift compares who can see
// the project now; this check also catches someone who was let in and out again
// between two checks, because the comment stays behind.

import { insidersAt, ledgerState } from './ledger.js';
import { isoTime } from './model.js';

export const WitnessStatus = Object.freeze({
  /** A recorded crossing covered the time of the comment. */
  RECORDED: 'recorded',
  /** No recorded crossing covered it. */
  UNRECORDED: 'unrecorded',
  /** Written before the wall was raised in Wall; not judged. */
  BEFORE_WALL: 'before-wall',
});

/**
 * @param {{ records: any[], comments: { itemKey: string, commentId?: string, accountId: string, createdAt: string }[],
 *           ignore?: string[] }} input  ignore: account ids left out (Wall's own app account)
 */
export function commentWitnesses({ records, comments, ignore = [] }) {
  const state = ledgerState(records);
  const raisedAt = state.wall?.raisedAt ?? null;
  const byPerson = new Map();
  const seen = new Set();
  for (const comment of comments ?? []) {
    const at = isoTime(comment.createdAt);
    if (!comment.accountId || !at || ignore.includes(comment.accountId)) continue;
    const key = comment.commentId ?? `${comment.itemKey}|${comment.accountId}|${at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let status;
    if (raisedAt && at < raisedAt) status = WitnessStatus.BEFORE_WALL;
    else status = insidersAt(state, at).some((c) => c.accountId === comment.accountId) ? WitnessStatus.RECORDED : WitnessStatus.UNRECORDED;
    if (!byPerson.has(comment.accountId)) byPerson.set(comment.accountId, { accountId: comment.accountId, comments: [] });
    byPerson.get(comment.accountId).comments.push({ itemKey: comment.itemKey, commentId: comment.commentId ?? null, at, status });
  }

  const people = [...byPerson.values()].map((p) => {
    const comments = p.comments.sort((a, b) => a.at.localeCompare(b.at));
    const unrecorded = comments.filter((c) => c.status === WitnessStatus.UNRECORDED);
    const judged = comments.filter((c) => c.status !== WitnessStatus.BEFORE_WALL);
    return {
      accountId: p.accountId,
      comments,
      count: comments.length,
      items: [...new Set(comments.map((c) => c.itemKey))].sort(),
      unrecorded: unrecorded.length,
      firstUnrecordedAt: unrecorded[0]?.at ?? null,
      status: unrecorded.length ? WitnessStatus.UNRECORDED : judged.length ? WitnessStatus.RECORDED : WitnessStatus.BEFORE_WALL,
      lastAt: comments[comments.length - 1].at,
    };
  });
  const order = { [WitnessStatus.UNRECORDED]: 0, [WitnessStatus.RECORDED]: 1, [WitnessStatus.BEFORE_WALL]: 2 };
  people.sort((a, b) => order[a.status] - order[b.status] || b.lastAt.localeCompare(a.lastAt));

  return {
    people,
    summary: {
      comments: seen.size,
      people: people.length,
      unrecordedPeople: people.filter((p) => p.status === WitnessStatus.UNRECORDED).length,
      unrecordedComments: people.reduce((n, p) => n + p.unrecorded, 0),
    },
  };
}
