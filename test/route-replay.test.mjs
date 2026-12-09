// The replay probe's own reading, which needs no model: the task out of a job's brief, and routes counted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskOf, tally } from '../probes/route-replay.mjs';

test('the replay probe reads a job\'s task out of its brief — what was given to sumo job new, without the rules before it or the guide after', () => {
  const brief = [
    '# Job j70 — Fix lineTotal ignoring quantity',
    '',
    'You are a worker.',
    '',
    '## The user\'s standing rules — they hold here too',
    'rule m1: run the tests before pushing',
    '',
    '## The task',
    '## Goal',
    'lineTotal must multiply by item.quantity.',
    '',
    '## Check',
    '`npm test`',
    '',
    '## How this kind of work is done here',
    'Reproduce first.',
    '',
    '## How to work',
    'Close with finish.',
  ].join('\n');
  assert.equal(taskOf(brief), '## Goal\nlineTotal must multiply by item.quantity.\n\n## Check\n`npm test`');
  assert.equal(taskOf(brief.replace('## How this kind of work is done here\nReproduce first.\n\n', '')), '## Goal\nlineTotal must multiply by item.quantity.\n\n## Check\n`npm test`', 'a brief with no guide ends at how to work');
  assert.equal(taskOf('# Job j1 — x\n\nno task section'), '', 'a brief of another shape has no task to give');
});

test('the replay probe counts routes the most taken first, each with its share', () => {
  assert.deepEqual(tally(['opus/high', 'sonnet/low', 'opus/high', 'sonnet/high', 'opus/high']), ['opus/high 3 (60%)', 'sonnet/high 1 (20%)', 'sonnet/low 1 (20%)']);
});
