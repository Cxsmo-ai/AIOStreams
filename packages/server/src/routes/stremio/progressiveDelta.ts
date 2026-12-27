/**
 * Progressive protocol v2: one scrape job shared by any number of readers, each
 * receiving only what changed since its own last frame. A reader that joins or
 * reconnects simply diffs from nothing, so resume needs no replay log.
 */

export interface DeltaEntry {
  key: string;
  json: string;
}

export interface DeltaSource {
  id: string;
  name: string;
  state: 'running' | 'done' | 'empty' | 'error' | 'cut_off';
  count: number;
  ms?: number;
  error?: string;
}

export interface DeltaOutcome {
  state: 'ok' | 'partial' | 'failed';
  failed: string[];
  elapsedMs: number;
}

/** Make keys unique, keeping the first occurrence's key stable. */
export function uniqueEntries<T extends DeltaEntry>(entries: T[]): T[] {
  const seen = new Map<string, number>();
  return entries.map((entry) => {
    const count = (seen.get(entry.key) ?? 0) + 1;
    seen.set(entry.key, count);
    return count === 1 ? entry : { ...entry, key: `${entry.key}~${count}` };
  });
}

export class ProgressiveJob {
  private readonly startedAt = Date.now();
  private readonly listeners = new Set<() => void>();
  private readonly failedSources = new Set<string>();
  version = 0;
  entries: DeltaEntry[] = [];
  sources: DeltaSource[] = [];
  outcome?: DeltaOutcome;

  private changed(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  setEntries(entries: DeltaEntry[]): void {
    if (this.outcome) return;
    this.entries = uniqueEntries(entries);
    this.changed();
  }

  setSources(sources: DeltaSource[]): void {
    if (this.outcome) return;
    this.sources = sources;
    for (const source of sources) {
      if (source.state === 'error') this.failedSources.add(source.id);
    }
    this.changed();
  }

  complete(entries: DeltaEntry[]): void {
    if (this.outcome) return;
    this.entries = uniqueEntries(entries);
    this.outcome = {
      state: this.failedSources.size ? 'partial' : 'ok',
      failed: [...this.failedSources],
      elapsedMs: Date.now() - this.startedAt,
    };
    this.changed();
  }

  fail(): void {
    if (this.outcome) return;
    this.outcome = {
      state: 'failed',
      failed: [...this.failedSources],
      elapsedMs: Date.now() - this.startedAt,
    };
    this.changed();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** What one reader already has, and the frames that bring it up to date. */
export class DeltaReader {
  private readonly streams = new Map<string, string>();
  private readonly sources = new Map<string, string>();
  private order = '[]';
  private seq = 0;
  private terminated = false;

  get done(): boolean {
    return this.terminated;
  }

  /** NDJSON lines (without newlines). `entry.json` is spliced in unparsed. */
  frames(job: ProgressiveJob): string[] {
    if (this.terminated) return [];
    const lines: string[] = [];

    for (const source of job.sources) {
      const json = JSON.stringify(source);
      if (this.sources.get(source.id) === json) continue;
      this.sources.set(source.id, json);
      lines.push(`{"event":"source","seq":${++this.seq},${json.slice(1)}`);
    }

    const failed = job.outcome?.state === 'failed';
    if (!failed) {
      const upsert: string[] = [];
      const keys = new Set<string>();
      for (const entry of job.entries) {
        keys.add(entry.key);
        if (this.streams.get(entry.key) === entry.json) continue;
        this.streams.set(entry.key, entry.json);
        upsert.push(
          `{"k":${JSON.stringify(entry.key)},"stream":${entry.json}}`
        );
      }
      const remove = [...this.streams.keys()].filter((key) => !keys.has(key));
      for (const key of remove) this.streams.delete(key);
      const order = JSON.stringify(job.entries.map((entry) => entry.key));
      const reordered = order !== this.order;
      this.order = order;
      if (upsert.length || remove.length || (reordered && this.seq > 0)) {
        lines.push(
          `{"event":"patch","seq":${++this.seq},"upsert":[${upsert.join(',')}],"remove":${JSON.stringify(remove)}` +
            `${reordered ? `,"order":${order}` : ''}}`
        );
      }
    }

    if (job.outcome) {
      this.terminated = true;
      const { state, failed: failedSources, elapsedMs } = job.outcome;
      lines.push(
        JSON.stringify(
          failed
            ? {
                event: 'error',
                seq: ++this.seq,
                code: 'resolution_failed',
                retryable: true,
              }
            : {
                event: 'complete',
                seq: ++this.seq,
                state,
                total: job.entries.length,
                failed: failedSources,
                elapsedMs,
              }
        )
      );
    }
    return lines;
  }
}

export interface JobRegistryOptions {
  /** How long a scrape keeps running after its last reader disconnects. */
  graceMs: number;
  /** How long a fully successful result answers new readers instantly. */
  resultTtlMs: number;
  maxJobs: number;
}

interface Held {
  job: ProgressiveJob;
  controller: AbortController;
  readers: number;
  timer?: NodeJS.Timeout;
}

/** Coalesces identical requests onto one running scrape. */
export class ProgressiveJobRegistry {
  private readonly jobs = new Map<string, Held>();

  constructor(private readonly options: JobRegistryOptions) {}

  get size(): number {
    return this.jobs.size;
  }

  acquire(
    key: string,
    run: (job: ProgressiveJob, signal: AbortSignal) => Promise<void>,
    fresh = false
  ): { job: ProgressiveJob; joined: boolean; release: () => void } {
    let held = this.jobs.get(key);
    // A failed job is never reused, so a retry scrapes again.
    if (held?.job.outcome && (fresh || held.job.outcome.state === 'failed')) {
      this.drop(key, held);
      held = undefined;
    }
    const joined = held !== undefined;
    if (!held) {
      const created: Held = {
        job: new ProgressiveJob(),
        controller: new AbortController(),
        readers: 0,
      };
      held = created;
      if (this.jobs.size < this.options.maxJobs) this.jobs.set(key, created);
      void run(created.job, created.controller.signal)
        .catch(() => created.job.fail())
        .then(() => {
          if (created.readers === 0) this.expire(key, created);
        });
    }
    const current = held;
    current.readers++;
    if (current.timer) clearTimeout(current.timer);
    current.timer = undefined;

    let released = false;
    return {
      job: current.job,
      joined,
      release: () => {
        if (released) return;
        released = true;
        if (--current.readers === 0) this.expire(key, current);
      },
    };
  }

  private expire(key: string, held: Held): void {
    if (held.timer) clearTimeout(held.timer);
    if (this.jobs.get(key) !== held) {
      // Over capacity or already replaced: nobody else can reach it.
      held.controller.abort();
      return;
    }
    const outcome = held.job.outcome;
    const delay = !outcome
      ? this.options.graceMs
      : outcome.state === 'ok'
        ? this.options.resultTtlMs
        : outcome.state === 'partial'
          ? this.options.graceMs // long enough for a reconnect
          : 0;
    held.timer = setTimeout(() => this.drop(key, held), delay);
    held.timer.unref?.();
  }

  private drop(key: string, held: Held): void {
    if (held.timer) clearTimeout(held.timer);
    if (this.jobs.get(key) === held) this.jobs.delete(key);
    if (held.readers === 0 && !held.job.outcome) {
      held.job.fail();
      held.controller.abort();
    }
  }
}
