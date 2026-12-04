import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RecordType, WitnessStatus, appendAll, commentWitnesses } from '../src/engine/index.js';
import { falconInputs } from './fixtures/ledger.js';

const ledger = (extra = []) => appendAll([], [...falconInputs(), ...extra]);

test('a comment inside a recorded crossing is covered; one without a crossing is not', () => {
  const out = commentWitnesses({
    records: ledger(),
    comments: [
      { itemKey: 'FALCON-1', commentId: 'c1', accountId: 'u-bea', createdAt: '2026-11-25T10:00:00.000Z' },
      { itemKey: 'FALCON-2', commentId: 'c2', accountId: 'u-kim', createdAt: '2026-11-26T11:00:00.000Z' },
      { itemKey: 'FALCON-1', commentId: 'c3', accountId: 'u-kim', createdAt: '2026-11-27T12:00:00.000Z' },
    ],
  });
  assert.deepEqual(out.summary, { comments: 3, people: 2, unrecordedPeople: 1, unrecordedComments: 2 });
  const [kim, bea] = out.people;
  assert.equal(kim.accountId, 'u-kim', 'unrecorded people come first');
  assert.equal(kim.status, WitnessStatus.UNRECORDED);
  assert.deepEqual(kim.items, ['FALCON-1', 'FALCON-2']);
  assert.equal(kim.firstUnrecordedAt, '2026-11-26T11:00:00.000Z');
  assert.equal(bea.status, WitnessStatus.RECORDED);
});

test('a comment written before the crossing was obtained, or after it ended, is not covered', () => {
  const records = ledger([
    { type: RecordType.CROSSING_ENDED, by: 'u-eli', at: '2026-12-01T10:00:00.000Z', data: { crossingId: 'X-FAY', endedAt: '2026-12-01T10:00:00.000Z', cause: 'removed' } },
  ]);
  const out = commentWitnesses({
    records,
    comments: [
      { itemKey: 'FALCON-3', commentId: 'early', accountId: 'u-gus', createdAt: '2026-11-23T09:00:00.000Z' },
      { itemKey: 'FALCON-3', commentId: 'during', accountId: 'u-fay', createdAt: '2026-11-28T09:00:00.000Z' },
      { itemKey: 'FALCON-3', commentId: 'after', accountId: 'u-fay', createdAt: '2026-12-02T09:00:00.000Z' },
    ],
  });
  const gus = out.people.find((p) => p.accountId === 'u-gus');
  const fay = out.people.find((p) => p.accountId === 'u-fay');
  assert.equal(gus.status, WitnessStatus.UNRECORDED, 'Gus commented the day before his crossing');
  assert.equal(fay.status, WitnessStatus.UNRECORDED);
  assert.deepEqual(fay.comments.map((c) => c.status), [WitnessStatus.RECORDED, WitnessStatus.UNRECORDED]);
  assert.equal(fay.unrecorded, 1);
});

test('comments from before the wall, from Wall itself and repeats are handled', () => {
  const out = commentWitnesses({
    records: ledger(),
    ignore: ['u-wall'],
    comments: [
      { itemKey: 'FALCON-1', commentId: 'old', accountId: 'u-zed', createdAt: '2026-11-19T09:00:00.000Z' },
      { itemKey: 'FALCON-1', commentId: 'bot', accountId: 'u-wall', createdAt: '2026-11-25T09:00:00.000Z' },
      { itemKey: 'FALCON-1', commentId: 'same', accountId: 'u-bea', createdAt: '2026-11-25T09:00:00.000Z' },
      { itemKey: 'FALCON-1', commentId: 'same', accountId: 'u-bea', createdAt: '2026-11-25T09:00:00.000Z' },
      { itemKey: 'FALCON-1', accountId: null, createdAt: '2026-11-25T09:00:00.000Z' },
    ],
  });
  assert.deepEqual(out.summary, { comments: 2, people: 2, unrecordedPeople: 0, unrecordedComments: 0 });
  assert.equal(out.people.find((p) => p.accountId === 'u-zed').status, WitnessStatus.BEFORE_WALL);
  assert.ok(!out.people.some((p) => p.accountId === 'u-wall'));
});
