import assert from 'node:assert/strict';
import test from 'node:test';
import { createLatestOnlyRunner } from './latestOnly.js';

test('runs the first value at once and then only the newest', async () => {
  const seen: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runner = createLatestOnlyRunner<number>(async (value) => {
    seen.push(value);
    if (value === 1) await gate;
  });
  runner.push(1);
  runner.push(2);
  runner.push(3);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  await runner.close();
  assert.deepEqual(seen, [1, 3]);
});

test('close drops queued values and surfaces failures', async () => {
  const runner = createLatestOnlyRunner<number>(() => {
    throw new Error('boom');
  });
  runner.push(1);
  await assert.rejects(runner.close(), /boom/);
});
