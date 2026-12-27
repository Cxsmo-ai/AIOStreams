import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DeltaReader,
  ProgressiveJob,
  ProgressiveJobRegistry,
} from './progressiveDelta.js';

const entry = (key: string, name = key) => ({
  key,
  json: JSON.stringify({ name }),
});

/** What a client ends up showing after applying frames. */
function client() {
  const streams = new Map<string, unknown>();
  let order: string[] = [];
  const events: any[] = [];
  return {
    events,
    apply(lines: string[]) {
      for (const line of lines) {
        const event = JSON.parse(line);
        events.push(event);
        if (event.event !== 'patch') continue;
        for (const key of event.remove) streams.delete(key);
        for (const { k, stream } of event.upsert) streams.set(k, stream);
        if (event.order) order = event.order;
      }
    },
    view: () => order.map((key) => (streams.get(key) as { name: string }).name),
  };
}

test('sends only changes and rebuilds the server order', () => {
  const job = new ProgressiveJob();
  const reader = new DeltaReader();
  const view = client();
  job.setEntries([entry('a'), entry('b')]);
  view.apply(reader.frames(job));
  job.setEntries([entry('c'), entry('a', 'a2')]);
  view.apply(reader.frames(job));
  assert.deepEqual(view.view(), ['c', 'a2']);
  const last = view.events.at(-1);
  assert.deepEqual(last.remove, ['b']);
  assert.equal(last.upsert.length, 2);
  assert.deepEqual(reader.frames(job), []);
  assert.deepEqual(
    view.events.map((event) => event.seq),
    view.events.map((_, index) => index + 1)
  );
});

test('a late reader gets the whole state, including an empty result', () => {
  const job = new ProgressiveJob();
  job.setEntries([entry('a')]);
  job.setSources([
    { id: 's', name: 'S', state: 'error', count: 0, error: 'timeout' },
  ]);
  job.complete([]);
  const view = client();
  view.apply(new DeltaReader().frames(job));
  assert.deepEqual(view.view(), []);
  const terminal = view.events.at(-1);
  assert.equal(terminal.event, 'complete');
  assert.equal(terminal.state, 'partial');
  assert.equal(terminal.total, 0);
});

test('duplicate keys stay distinct and failure ends with an error', () => {
  const job = new ProgressiveJob();
  const reader = new DeltaReader();
  const view = client();
  job.setEntries([entry('a', 'one'), entry('a', 'two')]);
  view.apply(reader.frames(job));
  assert.deepEqual(view.view(), ['one', 'two']);
  job.fail();
  view.apply(reader.frames(job));
  assert.equal(view.events.at(-1).event, 'error');
  assert.deepEqual(view.view(), ['one', 'two']);
});

test('identical requests share a scrape, and it is aborted only after the grace period', async () => {
  const registry = new ProgressiveJobRegistry({
    graceMs: 20,
    resultTtlMs: 1000,
    maxJobs: 5,
  });
  let runs = 0;
  let aborted = false;
  const run = (_job: ProgressiveJob, signal: AbortSignal) => {
    runs++;
    return new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        resolve();
      });
    });
  };
  const first = registry.acquire('k', run);
  const second = registry.acquire('k', run);
  assert.equal(second.joined, true);
  assert.equal(runs, 1);
  first.release();
  second.release();
  const resumed = registry.acquire('k', run);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(aborted, false);
  resumed.release();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(aborted, true);
  assert.equal(registry.size, 0);
});

test('a finished result is replayed, but never a failed one or when fresh is asked', async () => {
  const registry = new ProgressiveJobRegistry({
    graceMs: 0,
    resultTtlMs: 1000,
    maxJobs: 5,
  });
  let runs = 0;
  const run = async (job: ProgressiveJob) => {
    runs++;
    job.complete([entry('a')]);
  };
  registry.acquire('k', run).release();
  registry.acquire('k', run).release();
  assert.equal(runs, 1);
  registry.acquire('k', run, true).release();
  assert.equal(runs, 2);
  const broken = async () => {
    runs++;
    throw new Error('x');
  };
  registry.acquire('b', broken).release();
  await new Promise((resolve) => setImmediate(resolve));
  registry.acquire('b', broken).release();
  assert.equal(runs, 4);
});

test('a row keeps its key when another copy of the same file wins', () => {
  const job = new ProgressiveJob();
  const reader = new DeltaReader();
  const view = client();
  job.setEntries([{ ...entry('torrentA', 'one'), aliases: ['file'] }]);
  view.apply(reader.frames(job));
  job.setEntries([{ ...entry('debridB', 'two'), aliases: ['file'] }]);
  view.apply(reader.frames(job));
  assert.deepEqual(view.events.at(-1).remove, []);
  assert.equal(view.events.at(-1).upsert[0].k, 'torrentA');
  assert.deepEqual(view.view(), ['two']);
  // Both copies listed: the alias must not take the row from the first.
  job.setEntries([
    { ...entry('other', 'three'), aliases: ['file'] },
    { ...entry('debridB', 'two'), aliases: ['file'] },
  ]);
  view.apply(reader.frames(job));
  assert.deepEqual(view.view(), ['three', 'two']);
  assert.equal(job.entries[1].key, 'torrentA');
});
